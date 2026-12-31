import { execFile } from "child_process";
import { existsSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { promisify } from "util";

import {
  SecretScanningExecError,
  SecretScanningExecFailure,
  SecretScanningExecPhase
} from "../../models/scan-exec-error";
import { execFileBounded } from "./exec-file-bounded";

const execFileAsync = promisify(execFile);

// A killed orphan is reparented to PID 1, which in the test container is the vitest node process
// itself, and it never reaps a process it did not spawn, so the dead grandchild lingers as a
// zombie. `kill(pid, 0)` succeeds against a zombie, so where procfs exists the state is read
// directly instead.
const procfsAvailable = existsSync("/proc/self/stat");

const isProcessAlive = (pid: number) => {
  if (procfsAvailable) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The state character follows the parenthesized comm, which may itself contain spaces.
      return !stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
    } catch {
      return false;
    }
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const options = { phase: SecretScanningExecPhase.Scan, timeoutMs: 10_000 };

const run = (script: string) => execFileBounded("sh", ["-c", script], options);

describe("execFileBounded", () => {
  test("should resolve with captured output on success", async () => {
    // Action
    const output = await run("echo hello");

    // Assert
    expect(output.trim()).toBe("hello");
  });

  test("should treat a configured non-zero exit code as success", async () => {
    // Action
    const result = execFileBounded("sh", ["-c", "exit 77"], { ...options, successExitCodes: [0, 77] });

    // Assert
    await expect(result).resolves.toBeDefined();
  });

  test("should reject with the exit code and captured output on failure", async () => {
    // Action
    const error = (await run("echo boom >&2; exit 3").catch((err: unknown) => err)) as SecretScanningExecError;

    // Assert
    expect(error).toBeInstanceOf(SecretScanningExecError);
    expect(error.failure).toBe(SecretScanningExecFailure.ExitCode);
    expect(error.exitCode).toBe(3);
    expect(error.output).toContain("boom");
    // The command line and output must not leak into the message: it reaches the customer.
    expect(error.message).not.toContain("boom");
  });

  test("should redact credentials embedded in a URL out of the retained output", async () => {
    // Setup
    // What a clone against a rejected token can print: the remote URL carries the credential inline.
    const script =
      "echo \"fatal: could not read from 'https://x-access-token:ghs_supersecret@github.com/acme/app.git'\" >&2; exit 128";

    // Action
    const error = (await run(script).catch((err: unknown) => err)) as SecretScanningExecError;

    // Assert
    expect(error.output).not.toContain("ghs_supersecret");
    expect(error.output).not.toContain("x-access-token");
    expect(error.output).toContain("github.com/acme/app.git");
  });

  test("should decode multi-byte output split across chunk boundaries", async () => {
    // Setup
    // The halves of a 3-byte character are written separately. Written from node rather than a shell: `\xHH` is not
    // POSIX printf, so dash emits it literally.
    const script =
      "process.stdout.write(Buffer.from([0xe2, 0x9c])); setTimeout(() => process.stdout.write(Buffer.from([0x93])), 200);";

    // Action
    const output = await execFileBounded("node", ["-e", script], options);

    // Assert
    expect(output).toBe("✓");
  });

  test("should reject when the binary cannot be started", async () => {
    // Action
    const error = await execFileBounded("this-binary-does-not-exist", [], options).catch((err: unknown) => err);

    // Assert
    expect(error).toBeInstanceOf(SecretScanningExecError);
    expect((error as SecretScanningExecError).failure).toBe(SecretScanningExecFailure.Spawn);
  });

  test("should kill the whole process group on timeout, not just the direct child", async () => {
    // Setup
    // Mirrors the real shape: the scanner spawns a long-running grandchild (`git log -p`) that is the process
    // actually holding memory. Signalling only the direct child orphans it.
    const grandchildPidFile = join(tmpdir(), `scanner-client-grandchild-${process.pid}.pid`);

    // Action
    const error = await execFileBounded("sh", ["-c", `sh -c 'echo $$ > ${grandchildPidFile}; sleep 60' & wait`], {
      ...options,
      timeoutMs: 1_000
    }).catch((err: unknown) => err);

    // Assert
    expect(error).toBeInstanceOf(SecretScanningExecError);
    expect((error as SecretScanningExecError).failure).toBe(SecretScanningExecFailure.Timeout);
    const { stdout } = await execFileAsync("cat", [grandchildPidFile]);
    const grandchildPid = Number(stdout.trim());
    expect(Number.isNaN(grandchildPid)).toBe(false);
    expect(isProcessAlive(grandchildPid)).toBe(false);
    await execFileAsync("rm", ["-f", grandchildPidFile]);
  }, 15_000);
});
