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

describe("reconcileLinuxServerRemovals delivered certificate protection", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const deliveredKeystore = "/etc/ssl/app.p12";

  const reconcile = async (certificates: Record<string, object>, compositeRecordFiles?: string[]) => {
    const unlink = vi.fn((_path: string, cb: () => void) => cb());
    const removeCertificates = vi.fn(async () => []);
    const result = await reconcileLinuxServerRemovals({
      sftp: { unlink } as never,
      pkiSync: { id: "sync-1" } as never,
      certificateMap: {},
      deliveredPaths: new Set(),
      certificateSyncDAL: {
        findByPkiSyncId: vi.fn(async () => [
          {
            id: "rec-delivered",
            certificateId: "delivered-cert-id",
            externalIdentifier: deliveredKeystore,
            syncMetadata: { files: [deliveredKeystore] }
          },
          {
            id: "rec-composite",
            certificateId: "composite-cert-id",
            externalIdentifier: deliveredKeystore,
            syncMetadata: compositeRecordFiles ? { files: compositeRecordFiles } : null
          }
        ]),
        removeCertificates
      } as never,
      certificateDAL: {
        findActiveCertificatesByIds: vi.fn(async () => []),
        find: vi.fn(async ({ $in }: { $in: { id: string[] } }) => $in.id.map((id) => certificates[id]).filter(Boolean))
      } as never
    });
    return { result, unlink, removeCertificates };
  };

  const deliveredCertificate = (overrides: object = {}) => ({
    id: "delivered-cert-id",
    status: "active",
    notAfter: new Date(Date.now() + 30 * DAY_MS),
    renewedByCertificateId: "composite-cert-id",
    deletedAt: null,
    ...overrides
  });
  const expiredCompositeRenewal = {
    id: "composite-cert-id",
    status: "active",
    notAfter: new Date(Date.now() - DAY_MS),
    renewedByCertificateId: null,
    deletedAt: null
  };

  test("keeps a still-valid delivered keystore after its skipped composite renewal expires unrenewed", async () => {
    const { result, unlink, removeCertificates } = await reconcile({
      "delivered-cert-id": deliveredCertificate(),
      "composite-cert-id": expiredCompositeRenewal
    });

    expect(unlink).not.toHaveBeenCalled();
    expect(removeCertificates).not.toHaveBeenCalledWith("sync-1", ["delivered-cert-id"]);
    expect(result.removed).toBe(0);
  });

  test("deletes the delivered keystore once that certificate is revoked", async () => {
    const { unlink, removeCertificates } = await reconcile({
      "delivered-cert-id": deliveredCertificate({ status: "revoked" }),
      "composite-cert-id": expiredCompositeRenewal
    });

    expect(unlink).toHaveBeenCalledWith(deliveredKeystore, expect.any(Function));
    expect(removeCertificates).toHaveBeenCalledWith("sync-1", ["delivered-cert-id"]);
  });

  test("deletes the replaced files once the renewal delivered its own", async () => {
    const { unlink, removeCertificates } = await reconcile(
      {
        "delivered-cert-id": deliveredCertificate(),
        "composite-cert-id": expiredCompositeRenewal
      },
      ["/etc/ssl/renewal.pem"]
    );

    expect(unlink).toHaveBeenCalledWith(deliveredKeystore, expect.any(Function));
    expect(removeCertificates).toHaveBeenCalledWith("sync-1", ["delivered-cert-id"]);
  });

  test("looks up delivered certificates and their renewals in one query per renewal hop", async () => {
    const unlink = vi.fn((_path: string, cb: () => void) => cb());
    const certificates: Record<string, object> = {
      "first-delivered-id": deliveredCertificate({
        id: "first-delivered-id",
        renewedByCertificateId: "first-renewal-id"
      }),
      "second-delivered-id": deliveredCertificate({
        id: "second-delivered-id",
        renewedByCertificateId: "second-renewal-id"
      }),
      "first-renewal-id": { ...expiredCompositeRenewal, id: "first-renewal-id" },
      "second-renewal-id": { ...expiredCompositeRenewal, id: "second-renewal-id" }
    };
    const find = vi.fn(async ({ $in }: { $in: { id: string[] } }) =>
      $in.id.map((id) => certificates[id]).filter(Boolean)
    );

    await reconcileLinuxServerRemovals({
      sftp: { unlink } as never,
      pkiSync: { id: "sync-1" } as never,
      certificateMap: {},
      deliveredPaths: new Set(),
      certificateSyncDAL: {
        findByPkiSyncId: vi.fn(async () => [
          {
            id: "rec-first",
            certificateId: "first-delivered-id",
            externalIdentifier: "/etc/ssl/first.p12",
            syncMetadata: { files: ["/etc/ssl/first.p12"] }
          },
          {
            id: "rec-second",
            certificateId: "second-delivered-id",
            externalIdentifier: "/etc/ssl/second.p12",
            syncMetadata: { files: ["/etc/ssl/second.p12"] }
          }
        ]),
        removeCertificates: vi.fn(async () => [])
      } as never,
      certificateDAL: { findActiveCertificatesByIds: vi.fn(async () => []), find } as never
    });

    expect(find).toHaveBeenCalledTimes(2);
    expect(unlink).not.toHaveBeenCalled();
  });
});
