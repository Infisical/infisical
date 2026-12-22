import { spawn } from "child_process";
import { accessSync, constants as fsConstants } from "fs";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { logger } from "@app/lib/logger";

const DEFAULT_BIN_PATH = "/opt/openssl-pqc/bin/openssl";
const DEFAULT_LIB_PATH = "/opt/openssl-pqc/lib64:/opt/openssl-pqc/lib";
const PQC_OPENSSL_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_PQC_OPENSSL = 16;

export class PqcOpenSslExitError extends Error {
  readonly code: number;

  readonly stderr: string;

  constructor(code: number, stderr: string) {
    super(`PQC OpenSSL command failed (exit ${code}): ${stderr}`);
    this.name = "PqcOpenSslExitError";
    this.code = code;
    this.stderr = stderr;
  }
}

type TOpenSslWaiter = {
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
};

let activeOpenSslCalls = 0;
const pendingOpenSslWaiters: TOpenSslWaiter[] = [];

const withOpenSslSlot = async <T>(fn: (deadline: number) => Promise<T>): Promise<T> => {
  const deadline = Date.now() + PQC_OPENSSL_TIMEOUT_MS;
  if (activeOpenSslCalls < MAX_CONCURRENT_PQC_OPENSSL) {
    activeOpenSslCalls += 1;
  } else {
    await new Promise<void>((resolve, reject) => {
      const waiter: TOpenSslWaiter = {
        resolve,
        timer: setTimeout(() => {
          const idx = pendingOpenSslWaiters.indexOf(waiter);
          if (idx >= 0) pendingOpenSslWaiters.splice(idx, 1);
          reject(new Error(`PQC OpenSSL command timed out after ${PQC_OPENSSL_TIMEOUT_MS}ms`));
        }, PQC_OPENSSL_TIMEOUT_MS)
      };
      pendingOpenSslWaiters.push(waiter);
    });
  }

  try {
    return await fn(deadline);
  } finally {
    const next = pendingOpenSslWaiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
    } else {
      activeOpenSslCalls -= 1;
    }
  }
};

let resolvedBinPath: string | null = null;
let resolvedLibPath: string | null = null;

const getPqcOpenSSLBinPath = (): string => {
  if (!resolvedBinPath) {
    resolvedBinPath = process.env.PQC_OPENSSL_BIN_PATH || DEFAULT_BIN_PATH;
  }
  return resolvedBinPath;
};

const getPqcOpenSSLLibPath = (): string => {
  if (!resolvedLibPath) {
    resolvedLibPath = process.env.PQC_OPENSSL_LIB_PATH || DEFAULT_LIB_PATH;
  }
  return resolvedLibPath;
};

const buildPqcEnv = (): NodeJS.ProcessEnv => {
  const { OPENSSL_CONF, OPENSSL_MODULES, ...rest } = process.env;
  return {
    ...rest,
    LD_LIBRARY_PATH: [getPqcOpenSSLLibPath(), process.env.LD_LIBRARY_PATH].filter(Boolean).join(":")
  };
};

const execOpenSSLInner = (
  args: string[],
  stdin: Buffer | undefined,
  deadline: number
): Promise<{ stdout: Buffer<ArrayBuffer>; stderr: string; code: number }> => {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return Promise.reject(new Error(`PQC OpenSSL command timed out after ${PQC_OPENSSL_TIMEOUT_MS}ms`));
  }

  return new Promise((resolve, reject) => {
    const proc = spawn(getPqcOpenSSLBinPath(), args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildPqcEnv()
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill("SIGKILL");
      reject(new Error(`PQC OpenSSL command timed out after ${PQC_OPENSSL_TIMEOUT_MS}ms`));
    }, remainingMs);

    proc.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    proc.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    proc.stdin.on("error", () => {});

    proc.on("error", (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Error(`Failed to spawn PQC OpenSSL at '${getPqcOpenSSLBinPath()}': ${err.message}`));
    });

    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (signal) {
        reject(new Error(`PQC OpenSSL command terminated by signal ${signal}`));
        return;
      }
      resolve({
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString(),
        code: code ?? 1
      });
    });

    if (stdin) {
      proc.stdin.write(stdin);
    }
    proc.stdin.end();
  });
};

const execOpenSSL = (
  args: string[],
  stdin?: Buffer
): Promise<{ stdout: Buffer<ArrayBuffer>; stderr: string; code: number }> =>
  withOpenSslSlot((deadline) => execOpenSSLInner(args, stdin, deadline));

const execOpenSSLOrThrowInner = async (
  args: string[],
  stdin: Buffer | undefined,
  deadline: number
): Promise<Buffer<ArrayBuffer>> => {
  const { stdout, stderr, code } = await execOpenSSLInner(args, stdin, deadline);
  if (code !== 0) {
    throw new PqcOpenSslExitError(code, stderr);
  }
  return stdout;
};

const execOpenSSLOrThrow = (args: string[], stdin?: Buffer): Promise<Buffer<ArrayBuffer>> =>
  withOpenSslSlot((deadline) => execOpenSSLOrThrowInner(args, stdin, deadline));

let resolvedTempRoot: string | null = null;

const getPqcTempRoot = (): string => {
  if (!resolvedTempRoot) {
    try {
      accessSync("/dev/shm", fsConstants.W_OK);
      accessSync("/dev/shm", fsConstants.X_OK);
      resolvedTempRoot = "/dev/shm";
    } catch {
      resolvedTempRoot = tmpdir();
    }
  }
  return resolvedTempRoot;
};

const withSlottedTempDir = <T>(fn: (dir: string, deadline: number) => Promise<T>): Promise<T> => {
  return withOpenSslSlot(async (deadline) => {
    const dir = await mkdtemp(join(getPqcTempRoot(), "pqc-"));
    try {
      return await fn(dir, deadline);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
};

export const opensslGenpkey = async (algorithm: string): Promise<Buffer<ArrayBuffer>> => {
  return execOpenSSLOrThrow(["genpkey", "-algorithm", algorithm, "-outform", "DER"]);
};

export const opensslDerivePublicKey = async (privateDer: Buffer): Promise<Buffer<ArrayBuffer>> => {
  return execOpenSSLOrThrow(["pkey", "-inform", "DER", "-outform", "DER", "-pubout"], privateDer);
};

const contextArgs = (context?: string) => (context ? ["-pkeyopt", `context-string:${context}`] : []);

export const opensslSign = async (privateDer: Buffer, data: Buffer, context?: string): Promise<Buffer<ArrayBuffer>> => {
  return withSlottedTempDir(async (dir, deadline) => {
    const keyPath = join(dir, "key.der");
    const dataPath = join(dir, "data.bin");
    await Promise.all([writeFile(keyPath, privateDer, { mode: 0o600 }), writeFile(dataPath, data, { mode: 0o600 })]);
    return execOpenSSLOrThrowInner(
      ["pkeyutl", "-sign", "-inkey", keyPath, "-keyform", "DER", "-in", dataPath, ...contextArgs(context)],
      undefined,
      deadline
    );
  });
};

export const opensslVerify = async (
  publicDer: Buffer,
  signature: Buffer,
  data: Buffer,
  context?: string
): Promise<boolean> => {
  return withSlottedTempDir(async (dir, deadline) => {
    const keyPath = join(dir, "pub.der");
    const sigPath = join(dir, "sig.bin");
    const dataPath = join(dir, "data.bin");
    await Promise.all([
      writeFile(keyPath, publicDer, { mode: 0o600 }),
      writeFile(sigPath, signature, { mode: 0o600 }),
      writeFile(dataPath, data, { mode: 0o600 })
    ]);
    const {
      code,
      stderr,
      stdout: stdoutBuf
    } = await execOpenSSLInner(
      [
        "pkeyutl",
        "-verify",
        "-pubin",
        "-inkey",
        keyPath,
        "-keyform",
        "DER",
        "-sigfile",
        sigPath,
        "-in",
        dataPath,
        ...contextArgs(context)
      ],
      undefined,
      deadline
    );
    if (code === 0) return true;

    const output = `${stderr} ${String(stdoutBuf)}`;
    if (output.includes("Signature Verification Failure")) return false;

    throw new Error(`PQC OpenSSL verification failed (exit ${code}): ${stderr}`);
  });
};

export const opensslEncapsulate = async (
  publicDer: Buffer
): Promise<{ ciphertext: Buffer<ArrayBuffer>; sharedSecret: Buffer<ArrayBuffer> }> => {
  return withSlottedTempDir(async (dir, deadline) => {
    const keyPath = join(dir, "pub.der");
    const ctPath = join(dir, "ct.bin");
    await writeFile(keyPath, publicDer, { mode: 0o600 });
    const sharedSecret = await execOpenSSLOrThrowInner(
      ["pkeyutl", "-encap", "-pubin", "-inkey", keyPath, "-keyform", "DER", "-out", ctPath, "-secret", "-"],
      undefined,
      deadline
    );
    const ciphertext = await readFile(ctPath);
    return {
      ciphertext: Buffer.from(ciphertext),
      sharedSecret: Buffer.from(sharedSecret)
    };
  });
};

export const opensslDecapsulate = async (privateDer: Buffer, ciphertext: Buffer): Promise<Buffer<ArrayBuffer>> => {
  return withSlottedTempDir(async (dir, deadline) => {
    const keyPath = join(dir, "key.der");
    await writeFile(keyPath, privateDer, { mode: 0o600 });
    try {
      const sharedSecret = await execOpenSSLOrThrowInner(
        ["pkeyutl", "-decap", "-inkey", keyPath, "-keyform", "DER"],
        ciphertext,
        deadline
      );
      return Buffer.from(sharedSecret);
    } finally {
      await rm(keyPath, { force: true }).catch(() => {});
    }
  });
};

export const verifyPqcOpenSSLAvailability = async (): Promise<boolean> => {
  try {
    const { stdout, code } = await execOpenSSL(["version"]);
    if (code !== 0) {
      logger?.warn(
        "PQC OpenSSL binary not found or failed to execute. PQC certificate operations will not be available."
      );
      return false;
    }

    const version = stdout.toString().trim();
    logger?.info(`PQC OpenSSL detected: ${version}`);

    const [{ code: mldsaCode }, { code: mlkemCode }] = await Promise.all([
      execOpenSSL(["genpkey", "-algorithm", "ML-DSA-44", "-outform", "DER"]),
      execOpenSSL(["genpkey", "-algorithm", "ML-KEM-512", "-outform", "DER"])
    ]);
    if (mldsaCode !== 0 || mlkemCode !== 0) {
      logger?.warn(
        `PQC OpenSSL (${version}) does not support ML-DSA and ML-KEM. PQC operations will not be available.`
      );
      return false;
    }

    return true;
  } catch {
    logger?.warn("PQC OpenSSL binary not available. PQC certificate operations will not be available.");
    return false;
  }
};
