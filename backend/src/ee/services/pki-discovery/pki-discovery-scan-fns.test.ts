import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";

import { executeScan, findOrCreateNetworkInstallation, processDiscoveredCertificate } from "./pki-discovery-scan-fns";

vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

type TDeps = Parameters<typeof findOrCreateNetworkInstallation>[0];

const makeTx = (savepoint: object) =>
  ({ transaction: (cb: (sp: unknown) => unknown) => cb(savepoint) }) as unknown as Parameters<
    typeof findOrCreateNetworkInstallation
  >[1];

const data = {
  projectId: "c2a1f0e9-8d7c-4b6a-9f5e-4d3c2b1a0f9e",
  locationDetails: { ipAddress: "10.0.0.1", port: 443, protocol: "tls" },
  locationFingerprint: "fp-1",
  name: "10.0.0.1",
  scanTime: new Date("2026-10-21T00:00:00Z")
} as Parameters<typeof findOrCreateNetworkInstallation>[2];

describe("findOrCreateNetworkInstallation", () => {
  test("creates a new installation through a savepoint", async () => {
    const savepoint = {};
    const create = vi.fn().mockResolvedValue({ id: "installation-1" });
    const deps = {
      pkiCertificateInstallationDAL: {
        findByFingerprint: vi.fn().mockResolvedValue(undefined),
        create,
        updateById: vi.fn()
      }
    } as unknown as TDeps;

    const result = await findOrCreateNetworkInstallation(deps, makeTx(savepoint), data);

    expect(result).toEqual({ id: "installation-1" });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ locationFingerprint: "fp-1" }), savepoint);
  });

  test("recovers from a concurrent insert by re-reading and refreshing lastSeenAt", async () => {
    const tx = makeTx({});
    const findByFingerprint = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce({ id: "installation-2" });
    const create = vi.fn().mockRejectedValue({ code: DatabaseErrorCode.UniqueViolation });
    const updateById = vi.fn().mockResolvedValue(undefined);
    const deps = {
      pkiCertificateInstallationDAL: { findByFingerprint, create, updateById }
    } as unknown as TDeps;

    const result = await findOrCreateNetworkInstallation(deps, tx, data);

    expect(result).toEqual({ id: "installation-2" });
    expect(findByFingerprint).toHaveBeenCalledTimes(2);
    expect(updateById).toHaveBeenCalledWith("installation-2", { lastSeenAt: data.scanTime }, tx);
  });
});

describe("processDiscoveredCertificate", () => {
  const certResult = {
    pemChain: [],
    fingerprint: "ab".repeat(32),
    fingerprintSha1: "cd".repeat(20),
    commonName: "web.example.com",
    notBefore: new Date("2026-01-01T00:00:00.000Z"),
    notAfter: new Date("2026-04-01T00:00:00.000Z"),
    serialNumber: "0a1b2c"
  } as Parameters<typeof processDiscoveredCertificate>[0];

  it("links the certificate a concurrent scan inserted when the insert hits the unique index", async () => {
    const primary = { node: "primary" };
    const findOneLiveFirst = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce({ id: "cert-2" });
    const certificateDAL = {
      findOneLiveFirst,
      primaryNode: vi.fn().mockReturnValue(primary),
      transaction: vi
        .fn()
        .mockRejectedValue(new DatabaseError({ name: "Create", error: { code: DatabaseErrorCode.UniqueViolation } }))
    };

    const result = await processDiscoveredCertificate(certResult, "project-1", {
      certificateDAL,
      certificateBodyDAL: {},
      kmsEncryptor: vi.fn()
    } as unknown as Parameters<typeof processDiscoveredCertificate>[2]);

    expect(result).toEqual({ kind: "imported", certificateId: "cert-2", insertedStatus: null });
    expect(findOneLiveFirst).toHaveBeenNthCalledWith(
      2,
      { projectId: "project-1", fingerprintSha256: certResult.fingerprint },
      primary
    );
  });

  it("reports a certificate KMS could not encrypt as not saved, so the scan can try it again", async () => {
    const certificateDAL = {
      findOneLiveFirst: vi.fn().mockResolvedValue(undefined),
      primaryNode: vi.fn(),
      transaction: vi.fn()
    };

    const result = await processDiscoveredCertificate(
      { ...certResult, pemChain: ["-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"] },
      "project-1",
      {
        certificateDAL,
        certificateBodyDAL: {},
        kmsEncryptor: vi.fn().mockRejectedValue(new Error("KMS key is disabled"))
      } as unknown as Parameters<typeof processDiscoveredCertificate>[2]
    );

    expect(result).toEqual({ kind: "notSaved" });
    expect(certificateDAL.transaction).not.toHaveBeenCalled();
  });

  it("settles a serial number another live certificate holds as a duplicate rather than linking anything", async () => {
    const certificateDAL = {
      findOneLiveFirst: vi.fn().mockResolvedValue(undefined),
      primaryNode: vi.fn(),
      transaction: vi.fn().mockRejectedValue(
        new DatabaseError({
          name: "Create",
          error: { code: DatabaseErrorCode.UniqueViolation, constraint: "certificates_serialnumber_live_unique" }
        })
      )
    };

    const result = await processDiscoveredCertificate(certResult, "project-1", {
      certificateDAL,
      certificateBodyDAL: {},
      kmsEncryptor: vi.fn()
    } as unknown as Parameters<typeof processDiscoveredCertificate>[2]);

    expect(result).toEqual({ kind: "duplicateSerial" });
  });

  const makeExistingCertDAL = (existingCert: Record<string, unknown>) => ({
    findOneLiveFirst: vi.fn().mockResolvedValue(existingCert),
    primaryNode: vi.fn(),
    updateById: vi.fn().mockResolvedValue({})
  });

  const runWithExisting = (certificateDAL: ReturnType<typeof makeExistingCertDAL>, result = certResult) =>
    processDiscoveredCertificate(result, "project-1", {
      certificateDAL,
      certificateBodyDAL: {},
      kmsEncryptor: vi.fn()
    } as unknown as Parameters<typeof processDiscoveredCertificate>[2]);

  it("refreshes stale algorithms on a certificate discovery found before", async () => {
    const certificateDAL = makeExistingCertDAL({
      id: "cert-1",
      source: "discovered",
      keyAlgorithm: "2.16.840.1.101.3.4.3.18",
      signatureAlgorithm: null
    });

    const result = await runWithExisting(certificateDAL, {
      ...certResult,
      keyAlgorithm: "ML-DSA-65",
      signatureAlgorithm: "ML-DSA-65"
    });

    expect(result).toEqual({ kind: "imported", certificateId: "cert-1", insertedStatus: null });
    expect(certificateDAL.updateById).toHaveBeenCalledWith("cert-1", {
      keyAlgorithm: "ML-DSA-65",
      signatureAlgorithm: "ML-DSA-65"
    });
  });

  it("leaves issued certificates and unparsed algorithms alone", async () => {
    const issued = makeExistingCertDAL({ id: "cert-1", source: "issued", keyAlgorithm: "RSA_2048" });
    await runWithExisting(issued, { ...certResult, keyAlgorithm: "RSA_4096" });
    expect(issued.updateById).not.toHaveBeenCalled();

    const discovered = makeExistingCertDAL({
      id: "cert-2",
      source: "discovered",
      keyAlgorithm: "RSA_2048",
      signatureAlgorithm: "RSA-SHA256"
    });
    await runWithExisting(discovered, { ...certResult, keyAlgorithm: "RSA_2048" });
    expect(discovered.updateById).not.toHaveBeenCalled();
  });

  it("skips deleted certificates and still links when the refresh fails", async () => {
    const deleted = makeExistingCertDAL({
      id: "cert-1",
      source: "discovered",
      keyAlgorithm: "RSA-2048",
      deletedAt: new Date("2026-11-01T00:00:00Z")
    });
    await runWithExisting(deleted, { ...certResult, keyAlgorithm: "RSA_2048" });
    expect(deleted.updateById).not.toHaveBeenCalled();

    const failing = makeExistingCertDAL({ id: "cert-2", source: "discovered", keyAlgorithm: "RSA-2048" });
    failing.updateById.mockRejectedValue(new Error("connection reset"));
    const result = await runWithExisting(failing, { ...certResult, keyAlgorithm: "RSA_2048" });
    expect(result).toEqual({ kind: "imported", certificateId: "cert-2", insertedStatus: null });
  });
});

describe("executeScan reads the job where the scan was claimed", () => {
  const PRIMARY = "primary";
  const job = (gatewayId: string) => ({ id: "job-1", name: "network", projectId: "project-1", gatewayId });

  test.each([
    ["the replica hasn't received the job yet", undefined],
    ["the replica still holds the job as it was before an edit", job("gateway-old")]
  ])("when %s", async (_case, onReplica) => {
    const stopHere = new Error("stop after the job is read");
    const resolveEffectiveGatewayId = vi.fn().mockRejectedValue(stopHere);
    const deps = {
      pkiDiscoveryConfigDAL: {
        findById: vi.fn(async (_id: string, tx?: unknown) => (tx === PRIMARY ? job("gateway-new") : onReplica)),
        primaryNode: vi.fn(() => PRIMARY),
        transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx")),
        updateById: vi.fn(),
        recordScanOutcome: vi.fn()
      },
      pkiDiscoveryScanHistoryDAL: { create: vi.fn().mockResolvedValue({ id: "history-1" }), updateById: vi.fn() },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
      kmsKeyService: { encryptWithKmsKey: vi.fn().mockResolvedValue(vi.fn()) },
      gatewayRoutingService: { resolveEffectiveGatewayId }
    } as unknown as Parameters<typeof executeScan>[1];

    await expect(executeScan("job-1", deps)).rejects.toThrow(stopHere);

    expect(resolveEffectiveGatewayId).toHaveBeenCalledWith(expect.objectContaining({ gatewayId: "gateway-new" }));
  });
});
