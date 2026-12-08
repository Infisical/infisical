import { describe, expect, test, vi } from "vitest";

import { executeWinRMGatewayOperation } from "@app/services/app-connection/winrm";

import { reconcileWindowsServerRemovals } from "./windows-server-pki-sync-fns";

vi.mock("@app/services/app-connection/winrm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/services/app-connection/winrm")>()),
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
