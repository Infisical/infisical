import * as x509 from "@peculiar/x509";
import crypto from "crypto";
import { vi } from "vitest";

import { TPkiSyncWithCredentials } from "../pki-sync-types";
import {
  assertPaloAltoNetworksUnlinkKeepsProfileCertificate,
  buildManagedCertNamePattern,
  paloAltoNetworksPkiSyncFactory
} from "./palo-alto-networks-pki-sync-fns";

const panOsMock = vi.hoisted(() => ({ client: undefined as unknown }));

vi.mock("@app/services/app-connection/palo-alto-networks/palo-alto-networks-connection-fns", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("@app/services/app-connection/palo-alto-networks/palo-alto-networks-connection-fns")
    >();
  return {
    ...original,
    withPanOsClient: async (_connection: unknown, _deps: unknown, operation: (client: unknown) => Promise<unknown>) =>
      operation(panOsMock.client)
  };
});

const PROFILE_NAME = "mgmt-profile";

const buildKeyPairPem = async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const alg = {
    name: "RSASSA-PKCS1-v1_5",
    hash: "SHA-256",
    publicExponent: new Uint8Array([1, 0, 1]),
    modulusLength: 2048
  };
  const keys = {
    publicKey: await crypto.webcrypto.subtle.importKey(
      "spki",
      publicKey.export({ type: "spki", format: "der" }),
      alg,
      true,
      ["verify"]
    ),
    privateKey: await crypto.webcrypto.subtle.importKey(
      "pkcs8",
      privateKey.export({ type: "pkcs8", format: "der" }),
      alg,
      true,
      ["sign"]
    )
  };
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "0a1b2c3d",
    name: "CN=composite-test",
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
    signingAlgorithm: alg,
    keys: keys as CryptoKeyPair
  });
  return {
    cert: certificate.toString("pem"),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  };
};

describe("Palo Alto Networks syncCertificates SSL/TLS profile repoint", () => {
  const runSync = async (retainedDestinationIdentifiers?: Set<string>) => {
    const { cert, privateKey } = await buildKeyPairPem();
    const editConfig = vi.fn().mockResolvedValue(undefined);
    panOsMock.client = {
      username: "admin",
      op: vi.fn().mockResolvedValue({ system: { model: "PA-440" } }),
      getConfig: vi.fn(async (xpath: string) =>
        xpath.includes("ssl-tls-service-profile")
          ? { entry: [{ "@_name": PROFILE_NAME, certificate: "INF-OLD" }] }
          : { certificate: undefined }
      ),
      importFile: vi.fn().mockResolvedValue(undefined),
      editConfig,
      deleteConfig: vi.fn().mockResolvedValue(undefined),
      startCommit: vi.fn().mockResolvedValue(undefined),
      waitForJob: vi.fn()
    };
    const factory = paloAltoNetworksPkiSyncFactory({
      certificateSyncDAL: {
        removeCertificates: vi.fn(),
        findByPkiSyncId: vi.fn().mockResolvedValue([]),
        bulkUpdateSyncStatus: vi.fn(),
        findExternalIdentifiersInUse: vi.fn().mockResolvedValue(new Set()),
        claimExternalIdentifier: vi.fn(),
        setSyncMetadataFlag: vi.fn(),
        clearSyncMetadataFlag: vi.fn(),
        updateSyncMetadata: vi.fn()
      },
      certificateDAL: { find: vi.fn().mockResolvedValue([]) }
    } as unknown as Parameters<typeof paloAltoNetworksPkiSyncFactory>[0]);
    const pkiSync = {
      id: "sync-1",
      name: "pan-sync",
      projectId: "project-1",
      connection: { credentials: { hostname: "fw.example.com" } },
      destinationConfig: { sslTlsServiceProfileName: PROFILE_NAME },
      syncOptions: { canRemoveCertificates: true, certificateNameSchema: "INF-{{certificateId}}" },
      retainedDestinationIdentifiers
    } as unknown as TPkiSyncWithCredentials;

    const result = await factory.syncCertificates(pkiSync, {
      "INF-NEW": { cert, privateKey, certificateChain: "" }
    } as never);
    return { editConfig, result };
  };

  const profileEdits = (editConfig: ReturnType<typeof vi.fn>) =>
    editConfig.mock.calls.filter(([xpath]) =>
      String(xpath).endsWith(`ssl-tls-service-profile/entry[@name='${PROFILE_NAME}']/certificate`)
    );

  test("does not repoint the profile away from a retained certificate", async () => {
    const { editConfig, result } = await runSync(new Set(["INF-OLD"]));
    expect(result.uploaded).toBe(1);
    expect(profileEdits(editConfig)).toHaveLength(0);
  });

  test("repoints the profile to the new certificate when the current one is not retained", async () => {
    const { editConfig } = await runSync();
    expect(profileEdits(editConfig)).toEqual([[expect.any(String), "<certificate>INF-NEW</certificate>"]]);
  });
});

const SHORT_ID = "3hFkQ9xZr2mVw8LpT0aBcD";

describe("Palo Alto Networks buildManagedCertNamePattern (orphan cleanup detection)", () => {
  test("matches names built from the INF-{{shortCertificateId}} schema", () => {
    const pattern = buildManagedCertNamePattern("INF-{{shortCertificateId}}");
    expect(pattern.test(`INF-${SHORT_ID}`)).toBe(true);
    expect(pattern.test("mgmt-cert")).toBe(false);
  });

  test("never treats the imported CA chain objects as managed leaf certificates", () => {
    const pattern = buildManagedCertNamePattern("INF-{{shortCertificateId}}");
    expect(pattern.test("INF-CA-0123456789abcdef01234567")).toBe(false);
  });
});

describe("Palo Alto Networks SSL/TLS profile unlink check", () => {
  const pkiSync = {
    syncOptions: { canRemoveCertificates: true },
    destinationConfig: { sslTlsServiceProfileName: "mgmt-profile" }
  };
  const check = (overrides: Partial<Parameters<typeof assertPaloAltoNetworksUnlinkKeepsProfileCertificate>[0]>) => () =>
    assertPaloAltoNetworksUnlinkKeepsProfileCertificate({
      pkiSync,
      remainingCertificateCount: 0,
      unlinkedAtDestinationCount: 1,
      ...overrides
    });

  test("rejects removing the profile's last certificate without a replacement", () => {
    expect(check({})).toThrow(/Choose a replacement certificate/);
  });

  test("allows it when a replacement certificate is given", () => {
    expect(check({ removalOptions: { replacementCertificateName: "backup-cert" } })).not.toThrow();
  });

  test("allows it when another certificate remains on the sync", () => {
    expect(check({ remainingCertificateCount: 1 })).not.toThrow();
  });

  test("allows it when nothing unlinked is on the device", () => {
    expect(check({ unlinkedAtDestinationCount: 0 })).not.toThrow();
  });

  test("allows it when the sync does not remove certificates from the device", () => {
    expect(check({ pkiSync: { ...pkiSync, syncOptions: { canRemoveCertificates: false } } })).not.toThrow();
  });
});
