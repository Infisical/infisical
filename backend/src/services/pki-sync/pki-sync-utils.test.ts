import { addRenewedCertificateToSyncs } from "./pki-sync-utils";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

describe("addRenewedCertificateToSyncs", () => {
  const linkRenewal = async (oldSyncMetadata: Record<string, unknown>) => {
    const updateSyncMetadata = vi.fn(async () => undefined);
    const clearSyncMetadataFlag = vi.fn(async () => undefined);
    await addRenewedCertificateToSyncs("old-certificate-id", "new-certificate-id", {
      certificateSyncDAL: {
        findPkiSyncIdsByCertificateId: vi.fn(async () => ["sync-id"]),
        findByPkiSyncAndCertificate: vi.fn(async () => ({ externalIdentifier: "slot", syncMetadata: oldSyncMetadata })),
        addCertificates: vi.fn(async () => []),
        updateSyncMetadata,
        clearSyncMetadataFlag
      } as never
    });
    return { updateSyncMetadata, clearSyncMetadataFlag };
  };

  test("moves the default flag to the renewal and removes only that flag from the old record", async () => {
    const { updateSyncMetadata, clearSyncMetadataFlag } = await linkRenewal({
      isDefault: true,
      compositeSkipped: true
    });
    expect(updateSyncMetadata).toHaveBeenCalledWith("sync-id", "new-certificate-id", { isDefault: true }, undefined);
    expect(updateSyncMetadata).not.toHaveBeenCalledWith("sync-id", "old-certificate-id", expect.anything(), undefined);
    expect(clearSyncMetadataFlag).toHaveBeenCalledWith("sync-id", "isDefault", undefined, ["old-certificate-id"]);
  });
});
