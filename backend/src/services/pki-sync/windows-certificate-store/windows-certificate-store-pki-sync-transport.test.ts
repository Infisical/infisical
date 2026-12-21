import nodeCrypto from "node:crypto";

import * as x509 from "@peculiar/x509";
import forge from "node-forge";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { WinRMClient } from "@app/domains/platform/app-connections/ce/module";
import { generatePkcs12FromCertificate } from "@app/services/certificate/certificate-fns";

import { TCertificateMap, TPkiSyncWithCredentials } from "../pki-sync-types";
import { windowsCertificateStorePkiSyncFactory } from "./windows-certificate-store-pki-sync-fns";
import { STORE_SYNC_RESULT_MARKER } from "./windows-certificate-store-pki-sync-script";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
const executeWinRM = vi.fn<(operation: unknown) => Promise<unknown>>();

beforeEach(() => {
  vi.spyOn(WinRMClient.prototype, "execute").mockImplementation((operation) => executeWinRM(operation) as never);
});
vi.mock("../pki-sync-winrm-target-fns", () => ({
  buildWinRMTarget: vi.fn(async () => ({ credentials: { host: "web-01" }, gatewayId: "gateway" }))
}));
vi.mock("@app/services/certificate/certificate-fns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/services/certificate/certificate-fns")>();
  return { ...actual, generatePkcs12FromCertificate: vi.fn(actual.generatePkcs12FromCertificate) };
});

const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const PRIMARY = { primary: true };

const OID = {
  pbes2: "1.2.840.113549.1.5.13",
  aes256Cbc: "2.16.840.1.101.3.4.1.42",
  pbeWithSha1And3DesCbc: "1.2.840.113549.1.12.1.3",
  sha1: "1.3.14.3.2.26",
  pkcs8ShroudedKeyBag: "1.2.840.113549.1.12.10.1.2"
};

const issue = async (commonName: string) => {
  const keys = await globalThis.crypto.subtle.generateKey(
    { ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"]
  );
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: nodeCrypto.randomBytes(8).toString("hex"),
    name: `CN=${commonName}`,
    notBefore: new Date(),
    notAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
    signingAlgorithm: RSA,
    keys
  });
  const pkcs8 = Buffer.from(await globalThis.crypto.subtle.exportKey("pkcs8", keys.privateKey));
  return {
    cert: certificate.toString("pem"),
    privateKey: nodeCrypto
      .createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    pkcs8
  };
};

// The server: the key its key command creates, and the Windows build it reports.
type TServer = { build: number; keys?: { publicKey: nodeCrypto.KeyObject; privateKey: nodeCrypto.KeyObject } };

const inputOf = (command: string) => {
  const literal = /ConvertFrom-Json '((?:[^']|'')*)'/.exec(command);
  return JSON.parse((literal?.[1] ?? "{}").split("''").join("'")) as Record<string, unknown>;
};

// What the install command's PowerShell does with what it receives: unwrap the keys with the server's private key
// (RSA-OAEP with SHA-256), check HMAC-SHA256 over the IV and ciphertext, then decrypt AES-256-CBC. Written out here
// from the format, not from the backend's code, so a change on one side alone fails.
const openOnServer = (server: TServer, sealed: unknown) => {
  if (typeof sealed === "string") return { pfx: Buffer.from(sealed, "base64"), password: undefined };
  const { key, data, mac } = sealed as { key: string; data: string; mac: string };
  const unwrapped = nodeCrypto.privateDecrypt(
    {
      key: server.keys!.privateKey,
      padding: nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256"
    },
    Buffer.from(key, "base64")
  );
  const blob = Buffer.from(data, "base64");
  const expectedMac = nodeCrypto.createHmac("sha256", unwrapped.subarray(32, 64)).update(blob).digest();
  if (!nodeCrypto.timingSafeEqual(expectedMac, Buffer.from(mac, "base64"))) throw new Error("MAC check failed");
  const decipher = nodeCrypto.createDecipheriv("aes-256-cbc", unwrapped.subarray(0, 32), blob.subarray(0, 16));
  return {
    pfx: Buffer.concat([decipher.update(blob.subarray(16)), decipher.final()]),
    password: unwrapped.subarray(64).toString("base64"),
    unwrapped
  };
};

const harness = (server: TServer) => {
  const commands: string[] = [];
  const syncRow: Record<string, unknown> = { id: "sync", destinationState: { imported: [] } };

  vi.mocked(executeWinRM).mockImplementation(async (operation) => {
    const { command } = (operation as unknown as { params: { command: string } }).params;
    commands.push(command);
    const input = inputOf(command);
    let result: Record<string, unknown>;
    if ("keyName" in input && !input.pfx) {
      // The key command reports the build first and creates no key on a server too old for the sync.
      if (server.build < 14393) {
        result = { build: server.build };
      } else {
        // eslint-disable-next-line no-param-reassign
        server.keys = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 3072 });
        const jwk = server.keys.publicKey.export({ format: "jwk" });
        result = {
          build: server.build,
          modulus: Buffer.from(jwk.n!, "base64url").toString("base64"),
          exponent: Buffer.from(jwk.e!, "base64url").toString("base64")
        };
      }
    } else {
      result = { imported: true, deleted: [], stillBound: [], undeletable: [] };
    }
    return { exitCode: 0, stderr: "", stdout: `${STORE_SYNC_RESULT_MARKER}${JSON.stringify(result)}` } as never;
  });

  const factory = windowsCertificateStorePkiSyncFactory({
    certificateSyncDAL: {
      primaryNode: () => PRIMARY,
      findByPkiSyncId: vi.fn(async () => []),
      findByPkiSyncAndCertificate: vi.fn(async () => undefined),
      updateById: vi.fn(async () => undefined),
      addCertificates: vi.fn(async () => []),
      removeCertificates: vi.fn(async () => undefined)
    },
    certificateDAL: {
      primaryNode: () => PRIMARY,
      findActiveCertificatesByIds: vi.fn(async () => []),
      find: vi.fn(async () => [])
    },
    pkiSyncDAL: {
      primaryNode: () => PRIMARY,
      findByDestinationAndOrgId: vi.fn(async () => []),
      findById: vi.fn(async () => syncRow),
      updateById: vi.fn(async () => undefined),
      updateDestinationState: vi.fn(async (_id: string, update: (stored: unknown) => unknown) =>
        update(syncRow.destinationState)
      )
    },
    gatewayConnectionService: {},
    gatewayReadService: { getGatewayById: vi.fn(async () => ({ name: "gateway" })) },
    keyStore: {},
    kmsDataKeyService: {},
    certificateSecretDAL: { findOne: vi.fn() },
    kmsKeyService: {}
  } as unknown as Parameters<typeof windowsCertificateStorePkiSyncFactory>[0]);

  const pkiSync = {
    id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
    connectionId: "connection",
    connection: { app: "winrm", orgId: "org", credentials: { host: "web-01" } },
    destinationConfig: { store: "My" },
    syncOptions: { iisBindings: [], canRemoveCertificates: false, privateKeyAccess: [] }
  } as unknown as TPkiSyncWithCredentials;

  return { factory, pkiSync, commands };
};

const keyBagOf = (pfx: Buffer) => {
  const asn1 = forge.asn1.fromDer(pfx.toString("binary"));
  // PFX ::= SEQUENCE { version, authSafe ContentInfo, macData MacData }
  const macData = (asn1.value as forge.asn1.Asn1[])[2];
  const macAlgorithm = forge.asn1.derToOid(
    (
      (((macData.value as forge.asn1.Asn1[])[0].value as forge.asn1.Asn1[])[0].value as forge.asn1.Asn1[])[0]
        .value as string
    ).toString()
  );
  return { asn1, macAlgorithm };
};

const keyBagAlgorithm = (pfx: Buffer, password: string) => {
  const { asn1, macAlgorithm } = keyBagOf(pfx);
  const p12 = forge.pkcs12.pkcs12FromAsn1(asn1, true, password);
  const bag = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]?.[0];
  return { macAlgorithm, opened: Boolean(bag?.key), bag };
};

// The encryption algorithm the key bag names, read from the raw bag before forge decrypts it.
const shroudedKeyAlgorithm = (pfx: Buffer) => {
  const der = pfx.toString("binary");
  const pbes2 = der.includes(forge.asn1.oidToDer(OID.pbes2).getBytes());
  const tripleDes = der.includes(forge.asn1.oidToDer(OID.pbeWithSha1And3DesCbc).getBytes());
  const aes256 = der.includes(forge.asn1.oidToDer(OID.aes256Cbc).getBytes());
  return { pbes2, tripleDes, aes256 };
};

describe("Windows Server Certificate Store sync: what reaches the server", () => {
  let leaf: Awaited<ReturnType<typeof issue>>;
  const certificateMap = () =>
    ({
      "shop.example.com": {
        cert: leaf.cert,
        privateKey: leaf.privateKey,
        certificateId: "c1",
        commonName: "shop.example.com"
      }
    }) as unknown as TCertificateMap;

  beforeAll(async () => {
    leaf = await issue("shop.example.com");
  });

  beforeEach(() => {
    vi.mocked(executeWinRM).mockReset();
    vi.mocked(generatePkcs12FromCertificate).mockClear();
  });

  test("no command holds the .pfx, its password, the private key, or a key that decrypts them", async () => {
    const server: TServer = { build: 26100 };
    const run = harness(server);
    const result = await run.factory.syncCertificates(run.pkiSync, certificateMap());
    expect(result.details?.failedUploads).toBeUndefined();

    const [[{ password }]] = vi.mocked(generatePkcs12FromCertificate).mock.calls.slice(-1);
    const pfx = (await vi.mocked(generatePkcs12FromCertificate).mock.results.slice(-1)[0].value) as Buffer;
    const secrets: Record<string, string> = {
      password,
      "the .pfx": pfx.toString("base64"),
      "the private key": leaf.pkcs8.toString("base64")
    };
    const install = run.commands.map(inputOf).find((input) => "pfx" in input);
    const opened = openOnServer(server, install?.pfx);
    if (opened.unwrapped) {
      secrets["the unwrapped keys"] = opened.unwrapped.toString("base64");
      secrets["the AES key"] = opened.unwrapped.subarray(0, 32).toString("base64");
      secrets["the HMAC key"] = opened.unwrapped.subarray(32, 64).toString("base64");
    }

    expect(run.commands.length).toBeGreaterThanOrEqual(2);
    run.commands.forEach((command, index) => {
      Object.entries(secrets).forEach(([name, secret]) => {
        expect(command.includes(secret), `command ${index + 1} holds ${name}`).toBe(false);
        expect(
          command.toLowerCase().includes(Buffer.from(secret).toString("hex")),
          `command ${index + 1} holds ${name} as hex`
        ).toBe(false);
      });
    });
  });

  test("the server opens what the install command carries with the key only it holds, and gets the .pfx and its password", async () => {
    const server: TServer = { build: 26100 };
    const run = harness(server);
    await run.factory.syncCertificates(run.pkiSync, certificateMap());

    const [[{ password }]] = vi.mocked(generatePkcs12FromCertificate).mock.calls.slice(-1);
    const pfx = (await vi.mocked(generatePkcs12FromCertificate).mock.results.slice(-1)[0].value) as Buffer;
    const install = run.commands.map(inputOf).find((input) => "pfx" in input);
    const opened = openOnServer(server, install?.pfx);
    expect(opened.pfx.equals(pfx)).toBe(true);
    expect(opened.password).toBe(password);

    // Another key can't open it, and a changed ciphertext fails the MAC check.
    const other: TServer = { build: 26100, keys: nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 3072 }) };
    expect(() => openOnServer(other, install?.pfx)).toThrow();
    const sealed = install?.pfx as { key: string; data: string; mac: string };
    const blob = Buffer.from(sealed.data, "base64");
    blob[blob.length - 1] = (blob[blob.length - 1] + 1) % 256;
    expect(() => openOnServer(server, { ...sealed, data: blob.toString("base64") })).toThrow("MAC check failed");
  });

  test("a server before Windows Server 2019 gets the .pfx with a 3DES key bag and a SHA-1 MAC, which it can import", async () => {
    const server: TServer = { build: 14393 };
    const run = harness(server);
    const result = await run.factory.syncCertificates(run.pkiSync, certificateMap());
    expect(result.details?.failedUploads).toBeUndefined();

    const [[{ password }]] = vi.mocked(generatePkcs12FromCertificate).mock.calls.slice(-1);
    const install = run.commands.map(inputOf).find((input) => "pfx" in input);
    const { pfx } = openOnServer(server, install?.pfx);
    expect(shroudedKeyAlgorithm(pfx)).toEqual({ pbes2: false, tripleDes: true, aes256: false });
    const { macAlgorithm, opened } = keyBagAlgorithm(pfx, password);
    expect(macAlgorithm).toBe(OID.sha1);
    expect(opened).toBe(true);
  });

  test("a server on Windows Server 2019 or later gets the .pfx with an AES-256 key bag", async () => {
    const server: TServer = { build: 17763 };
    const run = harness(server);
    await run.factory.syncCertificates(run.pkiSync, certificateMap());

    const [[{ password }]] = vi.mocked(generatePkcs12FromCertificate).mock.calls.slice(-1);
    const install = run.commands.map(inputOf).find((input) => "pfx" in input);
    const { pfx } = openOnServer(server, install?.pfx);
    expect(shroudedKeyAlgorithm(pfx)).toEqual({ pbes2: true, tripleDes: false, aes256: true });
    const { macAlgorithm, opened } = keyBagAlgorithm(pfx, password);
    expect(macAlgorithm).toBe(OID.sha1);
    expect(opened).toBe(true);
  });

  test("a server older than Windows Server 2016 is refused once, by name, before anything on it changes", async () => {
    const server: TServer = { build: 9600 };
    const run = harness(server);
    const second = await issue("blog.example.com");
    const map = {
      ...certificateMap(),
      "blog.example.com": { cert: second.cert, privateKey: second.privateKey, certificateId: "c2" }
    } as unknown as TCertificateMap;

    await expect(run.factory.syncCertificates(run.pkiSync, map)).rejects.toThrow(
      "Windows Server 2016 or later. web-01 runs Windows build 9600"
    );
    expect(run.commands).toHaveLength(1);
    expect(inputOf(run.commands[0])).toMatchObject({
      keyName: "infisical-pki-sync-1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"
    });
    expect(server.keys).toBeUndefined();
  });
});
