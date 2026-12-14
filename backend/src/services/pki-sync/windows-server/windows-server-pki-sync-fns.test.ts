import { describe, expect, test, vi } from "vitest";

import { executeWinRMGatewayOperation } from "@app/domains/platform/app-connections/ce/module";

import { reconcileWindowsServerRemovals } from "./windows-server-pki-sync-fns";

vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/domains/platform/app-connections/ce/module")>()),
  executeWinRMGatewayOperation: vi.fn(async () => ({}))
}));

describe("reconcileWindowsServerRemovals composite retention", () => {
  test("deletes files of an unretained skipped composite renewal even while the composite cert is active", async () => {
    vi.mocked(executeWinRMGatewayOperation).mockClear();
    const removeCertificates = vi.fn(async () => []);

    const result = await reconcileWindowsServerRemovals({
      pkiSync: {
        id: "sync-1",
        unretainedSkippedCertificateIds: new Set(["composite-cert-id"])
      } as never,
      certificateMap: {},
      deliveredPaths: new Set(),
      target: {
        credentials: { host: "win.example.com", port: 5985, username: "u", password: "p", sslEnabled: false }
      } as never,
      certificateSyncDAL: {
        findByPkiSyncId: vi.fn(async () => [
          {
            id: "rec-1",
            certificateId: "composite-cert-id",
            externalIdentifier: "C:\\certs\\predecessor.pfx",
            syncMetadata: null
          }
        ]),
        removeCertificates
      } as never,
      certificateDAL: {
        findActiveCertificatesByIds: vi.fn(async () => [{ id: "composite-cert-id" }])
      } as never,
      gatewayDeps: {} as never
    });

    expect(result.removed).toBe(1);
    expect(executeWinRMGatewayOperation).toHaveBeenCalledWith(
      expect.objectContaining({ params: { paths: ["C:\\certs\\predecessor.pfx"] } }),
      expect.anything()
    );
    expect(removeCertificates).toHaveBeenCalledWith("sync-1", ["composite-cert-id"]);
  });
});

describe("reconcileWindowsServerRemovals delivered certificate protection", () => {
  test("keeps a still-valid delivered keystore after its skipped composite renewal expires unrenewed", async () => {
    vi.mocked(executeWinRMGatewayOperation).mockClear();
    const removeCertificates = vi.fn(async () => []);
    const deliveredKeystore = "C:\\certs\\app.pfx";
    const certificates: Record<string, object> = {
      "delivered-cert-id": {
        id: "delivered-cert-id",
        status: "active",
        notAfter: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        renewedByCertificateId: "composite-cert-id",
        deletedAt: null
      },
      "composite-cert-id": {
        id: "composite-cert-id",
        status: "active",
        notAfter: new Date(Date.now() - 24 * 60 * 60 * 1000),
        renewedByCertificateId: null,
        deletedAt: null
      }
    };

    await reconcileWindowsServerRemovals({
      pkiSync: { id: "sync-1" } as never,
      certificateMap: {},
      deliveredPaths: new Set(),
      target: {
        credentials: { host: "win.example.com", port: 5985, username: "u", password: "p", sslEnabled: false }
      } as never,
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
            syncMetadata: null
          }
        ]),
        removeCertificates
      } as never,
      certificateDAL: {
        findActiveCertificatesByIds: vi.fn(async () => []),
        find: vi.fn(async ({ $in }: { $in: { id: string[] } }) => $in.id.map((id) => certificates[id]).filter(Boolean))
      } as never,
      gatewayDeps: {} as never
    });

    expect(executeWinRMGatewayOperation).not.toHaveBeenCalled();
    expect(removeCertificates).not.toHaveBeenCalledWith("sync-1", expect.arrayContaining(["delivered-cert-id"]));
  });
});
