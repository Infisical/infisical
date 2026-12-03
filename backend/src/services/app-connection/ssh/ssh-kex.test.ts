import crypto from "node:crypto";

import { KexAlgorithm, Server } from "ssh2";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppConnection } from "../app-connection-enums";
import { SshConnectionMethod } from "./ssh-connection-enums";
import { getSshConnectionClient } from "./ssh-connection-fns";
import { TSshConnectionConfig } from "./ssh-connection-types";
import { FIPS_SSH_KEX_ALGORITHMS } from "./ssh-kex-fns";

const fipsState = vi.hoisted(() => ({ enabled: false }));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/validator", () => ({
  blockLocalAndPrivateIpAddresses: vi.fn()
}));

vi.mock("@app/lib/crypto/cryptography", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/crypto/cryptography")>();
  return {
    ...actual,
    crypto: Object.assign(Object.create(actual.crypto) as object, { isFipsModeEnabled: () => fipsState.enabled })
  };
});

describe("ssh key exchange", () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" }
  });

  const config = {
    app: AppConnection.SSH,
    method: SshConnectionMethod.Password,
    credentials: { host: "ssh.example.internal", port: 0, username: "svc", password: "pw" },
    orgId: "org"
  } as unknown as TSshConnectionConfig;

  let server: Server | undefined;

  const startServer = async (kex?: KexAlgorithm[]) => {
    const negotiated: string[] = [];
    server = new Server({ hostKeys: [privateKey], ...(kex ? { algorithms: { kex } } : {}) }, (client) => {
      client.on("handshake", (info) => negotiated.push(info.kex));
      client.on("authentication", (ctx) => ctx.accept());
      client.on("ready", () => client.end());
      client.on("error", () => {});
    });
    const port = await new Promise<number>((resolve) => {
      server!.listen(0, "127.0.0.1", () => resolve((server!.address() as { port: number }).port));
    });
    return { port, negotiated };
  };

  const connect = async (port: number) => {
    const client = await getSshConnectionClient(config, "127.0.0.1", port, { maxRetries: 1, retryDelay: 0 });
    client.end();
  };

  afterEach(() => {
    server?.close();
    server = undefined;
    fipsState.enabled = false;
  });

  // The OpenSSL 3.5 FIPS module has no X25519, so under it ssh2's default can't be negotiated by either side.
  const isX25519Usable = (() => {
    try {
      crypto.generateKeyPairSync("x25519");
      return true;
    } catch {
      return false;
    }
  })();

  it.runIf(isX25519Usable)("keeps ssh2's default key exchange outside FIPS mode", async () => {
    const { port, negotiated } = await startServer();
    await connect(port);
    expect(negotiated[0]).toMatch(/^curve25519-sha256/);
  });

  it("never offers curve25519 in FIPS mode", async () => {
    fipsState.enabled = true;
    const { port, negotiated } = await startServer();
    await connect(port);
    expect(FIPS_SSH_KEX_ALGORITHMS).toContain(negotiated[0]);
    expect(negotiated[0]).not.toMatch(/curve25519/);
  });

  it("tells the user what to enable when a server only offers non-FIPS key exchange", async () => {
    fipsState.enabled = true;
    const { port } = await startServer(["curve25519-sha256"]);
    await expect(connect(port)).rejects.toThrow(
      "SSH Error: The SSH server at 'ssh.example.internal' offers no key exchange method allowed in FIPS mode."
    );
  });
});
