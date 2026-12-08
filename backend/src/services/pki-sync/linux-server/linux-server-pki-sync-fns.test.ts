import { describe, expect, test, vi } from "vitest";

import { reconcileLinuxServerRemovals } from "./linux-server-pki-sync-fns";

describe("reconcileLinuxServerRemovals composite retention", () => {
  test("deletes files of an unretained skipped composite renewal even while the composite cert is active", async () => {
    const unlink = vi.fn((_path: string, cb: () => void) => cb());
    const removeCertificates = vi.fn(async () => []);

    const result = await reconcileLinuxServerRemovals({
      sftp: { unlink } as never,
      pkiSync: {
        id: "sync-1",
        unretainedSkippedCertificateIds: new Set(["composite-cert-id"])
      } as never,
      certificateMap: {},
      deliveredPaths: new Set(),
      certificateSyncDAL: {
        findByPkiSyncId: vi.fn(async () => [
          {
            id: "rec-1",
            certificateId: "composite-cert-id",
            externalIdentifier: "/etc/ssl/predecessor.pem",
            syncMetadata: null
          }
        ]),
        removeCertificates
      } as never,
      certificateDAL: {
        findActiveCertificatesByIds: vi.fn(async () => [{ id: "composite-cert-id" }])
      } as never
    });

    expect(result.removed).toBe(1);
    expect(unlink).toHaveBeenCalledWith("/etc/ssl/predecessor.pem", expect.any(Function));
    expect(removeCertificates).toHaveBeenCalledWith("sync-1", ["composite-cert-id"]);
  });

  test("preserves files while the predecessor identifier is retained", async () => {
    const unlink = vi.fn((_path: string, cb: () => void) => cb());
    const removeCertificates = vi.fn(async () => []);

    const result = await reconcileLinuxServerRemovals({
      sftp: { unlink } as never,
      pkiSync: {
        id: "sync-1",
        retainedDestinationIdentifiers: new Set(["/etc/ssl/predecessor.pem"])
      } as never,
      certificateMap: {},
      deliveredPaths: new Set(),
      certificateSyncDAL: {
        findByPkiSyncId: vi.fn(async () => [
          {
            id: "rec-1",
            certificateId: "composite-cert-id",
            externalIdentifier: "/etc/ssl/predecessor.pem",
            syncMetadata: null
          }
        ]),
        removeCertificates
      } as never,
      certificateDAL: {
        findActiveCertificatesByIds: vi.fn(async () => [{ id: "composite-cert-id" }])
      } as never
    });

    expect(result.removed).toBe(0);
    expect(unlink).not.toHaveBeenCalled();
    expect(removeCertificates).not.toHaveBeenCalled();
  });

  test("keeps active certificate files when the tracking row records files delivered for that certificate itself", async () => {
    const unlink = vi.fn((_path: string, cb: () => void) => cb());
    const removeCertificates = vi.fn(async () => []);

    const result = await reconcileLinuxServerRemovals({
      sftp: { unlink } as never,
      pkiSync: {
        id: "sync-1",
        unretainedSkippedCertificateIds: new Set(["composite-cert-id"])
      } as never,
      certificateMap: {},
      deliveredPaths: new Set(),
      certificateSyncDAL: {
        findByPkiSyncId: vi.fn(async () => [
          {
            id: "rec-1",
            certificateId: "composite-cert-id",
            externalIdentifier: "/etc/ssl/composite.pem",
            syncMetadata: { files: ["/etc/ssl/composite.pem", "/etc/ssl/composite.key"] }
          }
        ]),
        removeCertificates
      } as never,
      certificateDAL: {
        findActiveCertificatesByIds: vi.fn(async () => [{ id: "composite-cert-id" }])
      } as never
    });

    expect(result.removed).toBe(0);
    expect(unlink).not.toHaveBeenCalled();
    expect(removeCertificates).not.toHaveBeenCalled();
  });
});
