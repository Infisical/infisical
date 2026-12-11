import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { applyAsyncIssuedCertificateSettings } from "./async-issued-certificate-fns";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const NOT_BEFORE = new Date("2026-12-01T00:00:00.000Z");
const NOT_AFTER = new Date("2027-03-01T00:00:00.000Z");

const buildDeps = () => {
  const certificateDAL = {
    findById: vi.fn(async (id: string, tx?: unknown) => {
      if (id === "original-cert") return { id, applicationId: "app-1" };
      if (tx !== "primary") return undefined;
      return { id, notBefore: NOT_BEFORE, notAfter: NOT_AFTER, renewBeforeDays: null };
    }),
    updateById: vi.fn(async () => ({})),
    primaryNode: vi.fn(() => "primary")
  };
  const certificateSyncDAL = {
    findPkiSyncIdsByCertificateId: vi.fn(async () => ["sync-1"]),
    addCertificates: vi.fn(async () => []),
    findByPkiSyncAndCertificate: vi.fn(async () => undefined),
    updateSyncMetadata: vi.fn(async () => undefined),
    primaryNode: vi.fn(() => "primary")
  };
  const pkiSyncQueue = {
    queuePkiSyncSyncCertificatesById: vi.fn(async () => undefined),
    queuePkiSyncLinkMatchingCertificates: vi.fn(async () => undefined)
  };
  return {
    certificateDAL,
    certificateSyncDAL,
    pkiSyncQueue,
    deps: {
      certificateDAL,
      certificateProfileDAL: {
        findByIdWithConfigs: vi.fn(async () => ({ apiConfig: { autoRenew: true, renewBeforeDays: 30 } }))
      },
      certificateSyncDAL,
      pkiSyncDAL: { find: vi.fn(async () => [{ id: "sync-1", isAutoSyncEnabled: true }]) },
      pkiSyncQueue
    } as never
  };
};

describe("applyAsyncIssuedCertificateSettings", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("carries a renewal's application, renewal window and syncs over to the replacement certificate", async () => {
    const { deps, certificateDAL, certificateSyncDAL, pkiSyncQueue } = buildDeps();

    const scopedApplicationId = await applyAsyncIssuedCertificateSettings(deps, {
      issuedCertificateId: "new-cert",
      isRenewal: true,
      originalCertificateId: "original-cert",
      profileId: "profile-1",
      certificateRequestId: "request-1"
    });

    expect(scopedApplicationId).toBe("app-1");
    expect(certificateDAL.updateById).toHaveBeenCalledWith("new-cert", { applicationId: "app-1" });
    expect(certificateDAL.updateById).toHaveBeenCalledWith("new-cert", { renewBeforeDays: 30 });
    expect(certificateSyncDAL.addCertificates).toHaveBeenCalledWith(
      "sync-1",
      [expect.objectContaining({ certificateId: "new-cert" })],
      "primary"
    );
    expect(pkiSyncQueue.queuePkiSyncSyncCertificatesById).toHaveBeenCalledWith({ syncId: "sync-1" });
    expect(pkiSyncQueue.queuePkiSyncLinkMatchingCertificates).toHaveBeenCalledWith({
      certificateId: "new-cert",
      applicationId: "app-1"
    });
  });

  test("leaves the application and sync links to the CA when it finalized the renewal itself", async () => {
    const { deps, certificateDAL, certificateSyncDAL, pkiSyncQueue } = buildDeps();

    const scopedApplicationId = await applyAsyncIssuedCertificateSettings(deps, {
      issuedCertificateId: "new-cert",
      isRenewal: true,
      originalCertificateId: "original-cert",
      profileId: "profile-1",
      certificateRequestId: "request-1",
      caFinalizedRenewal: { replacedCertificateId: "replaced-cert" }
    });

    expect(scopedApplicationId).toBeNull();
    expect(certificateDAL.updateById).not.toHaveBeenCalledWith("new-cert", { applicationId: "app-1" });
    expect(certificateSyncDAL.addCertificates).not.toHaveBeenCalled();
    expect(certificateSyncDAL.findPkiSyncIdsByCertificateId).toHaveBeenCalledWith("new-cert", "primary");
    expect(pkiSyncQueue.queuePkiSyncSyncCertificatesById).toHaveBeenCalledWith({ syncId: "sync-1" });
  });

  test("keeps the application and changes nothing when no certificate was issued", async () => {
    const { deps, certificateDAL, certificateSyncDAL } = buildDeps();

    const scopedApplicationId = await applyAsyncIssuedCertificateSettings(deps, {
      issuedCertificateId: null,
      applicationId: "app-2",
      profileId: "profile-1"
    });

    expect(scopedApplicationId).toBe("app-2");
    expect(certificateDAL.updateById).not.toHaveBeenCalled();
    expect(certificateSyncDAL.addCertificates).not.toHaveBeenCalled();
  });
});
