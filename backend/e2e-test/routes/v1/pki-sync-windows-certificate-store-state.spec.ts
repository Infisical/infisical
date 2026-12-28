import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { CertificateSyncStatus } from "@app/services/certificate-sync/certificate-sync-enums";
import { CertStatus } from "@app/services/certificate/certificate-types";
import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";
import { WindowsCertificateStoreName } from "@app/services/pki-sync/windows-certificate-store";

import {
  createActiveCertManagerProject,
  createApplicationWithApiProfile,
  createCertificateProfile,
  createInternalRootCa,
  issueApplicationCertificate
} from "../../testUtils/cert-manager";
import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { overrideLicenseFeatures } from "../../testUtils/license";

const auth = (authToken: string) => ({ authorization: `Bearer ${authToken}` });

const createWinRmConnectionRow = async (orgId: string) => {
  const [gateway] = await testDb(TableName.GatewayV2)
    .insert({
      orgId,
      name: `gw-${randomUUID().slice(0, 8)}`,
      heartbeat: new Date(),
      cliVersion: "0.43.124"
    })
    .returning("id");
  const { id: gatewayId } = gateway;

  const [connection] = await testDb(TableName.AppConnection)
    .insert({
      orgId,
      name: `winrm-${randomUUID().slice(0, 8)}`,
      app: AppConnectionProvider.WinRM,
      method: "ntlm",
      encryptedCredentials: Buffer.from("e2e-placeholder"),
      gatewayId
    })
    .returning("id");

  return connection.id;
};

const createWindowsStoreSyncRow = async (dto: {
  projectId: string;
  connectionId: string;
  applicationId: string;
  name?: string;
  certificateIds?: string[];
  filters?: Record<string, unknown> | null;
  syncOptions?: Record<string, unknown>;
}) => {
  const [sync] = await testDb(TableName.PkiSync)
    .insert({
      name: dto.name ?? `win-store-${randomUUID().slice(0, 8)}`,
      destination: PkiSync.WindowsCertificateStore,
      projectId: dto.projectId,
      applicationId: dto.applicationId,
      connectionId: dto.connectionId,
      isAutoSyncEnabled: false,
      destinationConfig: { store: WindowsCertificateStoreName.My },
      syncOptions: {
        canImportCertificates: false,
        canRemoveCertificates: true,
        certificateNameSchema: "{{commonName}}",
        ...dto.syncOptions
      },
      filters: dto.filters ?? null
    })
    .returning("*");

  if (dto.certificateIds?.length) {
    await testDb(TableName.CertificateSync).insert(
      dto.certificateIds.map((certificateId) => ({
        pkiSyncId: sync.id,
        certificateId,
        syncStatus: CertificateSyncStatus.Pending
      }))
    );
  }

  return sync as {
    id: string;
    syncOptions: {
      canRemoveCertificates?: boolean;
      iisBindings?: { siteName: string; port: number; ipAddress?: string; hostname?: string; sni?: boolean }[];
      privateKeyAccess?: { identity: string }[];
    };
  };
};

const patchWindowsStoreSync = (dto: { authToken: string; syncId: string; body: Record<string, unknown> }) =>
  testServer.inject({
    method: "PATCH",
    url: `/api/v1/cert-manager/syncs/windows-certificate-store/${dto.syncId}`,
    headers: auth(dto.authToken),
    body: dto.body
  });

const unlinkCertificates = (dto: { authToken: string; syncId: string; certificateIds: string[] }) =>
  testServer.inject({
    method: "DELETE",
    url: `/api/v1/cert-manager/syncs/${dto.syncId}/certificates`,
    headers: auth(dto.authToken),
    body: { certificateIds: dto.certificateIds }
  });

describe("Windows Server Certificate Store PKI sync state decisions", async () => {
  let restoreLicense: () => void;
  let cleanupOrg: () => Promise<void>;
  let authToken = "";
  let orgId = "";
  let projectId = "";
  let connectionId = "";
  let applicationId = "";
  let profileId = "";

  beforeAll(async () => {
    restoreLicense = overrideLicenseFeatures({
      maxCas: 100,
      maxInternalCas: 100,
      pkiSyncs: true
    });
    const isolated = await createIsolatedOrgAndProject("win-cert-store-state");
    authToken = isolated.authToken;
    orgId = isolated.orgId;
    cleanupOrg = isolated.cleanup;

    projectId = await createActiveCertManagerProject(authToken);
    connectionId = await createWinRmConnectionRow(orgId);
    const caId = await createInternalRootCa({ projectId, authToken });
    const profile = await createCertificateProfile({
      projectId,
      caId,
      commonNames: ["*.win-state.example.com"],
      authToken
    });
    profileId = profile.id;
    const application = await createApplicationWithApiProfile({ projectId, profileId, authToken });
    applicationId = application.id;
  });

  afterAll(async () => {
    restoreLicense?.();
    await cleanupOrg?.();
  });

  test("partial PATCH of syncOptions preserves stored iisBindings and privateKeyAccess", async () => {
    const bindings = [
      { siteName: "Default Web Site", port: 443, ipAddress: "*", hostname: "app.win-state.example.com", sni: true }
    ];
    const accounts = [{ identity: "IIS_IUSRS" }];

    const created = await createWindowsStoreSyncRow({
      projectId,
      connectionId,
      applicationId,
      syncOptions: {
        canRemoveCertificates: false,
        iisBindings: bindings,
        privateKeyAccess: accounts
      }
    });

    const res = await patchWindowsStoreSync({
      authToken,
      syncId: created.id,
      body: {
        syncOptions: {
          canRemoveCertificates: true
        }
      }
    });

    expect(res.statusCode, res.payload).toBe(200);
    const updated = res.json<{
      syncOptions: {
        canRemoveCertificates: boolean;
        iisBindings: typeof bindings;
        privateKeyAccess: typeof accounts;
      };
    }>();
    expect(updated.syncOptions.canRemoveCertificates).toBe(true);
    expect(updated.syncOptions.iisBindings).toEqual(bindings);
    expect(updated.syncOptions.privateKeyAccess).toEqual(accounts);
  });

  test("saving iisBindings refuses >1 live certificate but allows 1 live plus 1 revoked certificate", async () => {
    const certA = await issueApplicationCertificate({
      profileId,
      applicationId,
      commonName: "cap-a.win-state.example.com",
      authToken
    });
    const certB = await issueApplicationCertificate({
      profileId,
      applicationId,
      commonName: "cap-b.win-state.example.com",
      authToken
    });

    const [certARow] = await testDb(TableName.Certificate).where({ id: certA }).select("orderId");
    await testDb(TableName.Certificate).where({ id: certB }).update({ orderId: certARow.orderId });
    const sync = await createWindowsStoreSyncRow({
      projectId,
      connectionId,
      applicationId,
      certificateIds: [certA, certB],
      filters: { certificateOrderIds: [certARow.orderId] },
      syncOptions: { canRemoveCertificates: true }
    });

    const iisBindings = [
      { siteName: "Default Web Site", port: 443, ipAddress: "*", hostname: "cap.win-state.example.com", sni: true }
    ];

    const refusedRes = await patchWindowsStoreSync({
      authToken,
      syncId: sync.id,
      body: { syncOptions: { iisBindings } }
    });
    expect(refusedRes.statusCode, refusedRes.payload).toBe(400);

    await testDb(TableName.Certificate).where({ id: certB }).update({ status: CertStatus.REVOKED });

    const allowedRes = await patchWindowsStoreSync({
      authToken,
      syncId: sync.id,
      body: { syncOptions: { iisBindings } }
    });
    expect(allowedRes.statusCode, allowedRes.payload).toBe(200);
    expect(allowedRes.json<{ syncOptions: { iisBindings: typeof iisBindings } }>().syncOptions.iisBindings).toEqual(
      iisBindings
    );
  });

  test("unlinking the only certificate served by IIS bindings is refused", async () => {
    const certId = await issueApplicationCertificate({
      profileId,
      applicationId,
      commonName: "unlink.win-state.example.com",
      authToken
    });

    const [certRow] = await testDb(TableName.Certificate).where({ id: certId }).select("orderId");
    const sync = await createWindowsStoreSyncRow({
      projectId,
      connectionId,
      applicationId,
      certificateIds: [certId],
      filters: { certificateOrderIds: [certRow.orderId] },
      syncOptions: {
        canRemoveCertificates: true,
        iisBindings: [
          {
            siteName: "Default Web Site",
            port: 443,
            ipAddress: "*",
            hostname: "unlink.win-state.example.com",
            sni: true
          }
        ]
      }
    });

    await testDb(TableName.CertificateSync).where({ pkiSyncId: sync.id, certificateId: certId }).update({
      syncStatus: CertificateSyncStatus.Succeeded,
      externalIdentifier: "AABBCCDD00112233445566778899AABBCCDD0011"
    });

    const res = await unlinkCertificates({
      authToken,
      syncId: sync.id,
      certificateIds: [certId]
    });

    expect(res.statusCode, res.payload).toBe(400);
    expect(res.json<{ message: string }>().message).toContain(
      "This change unlinks the certificate the sync's IIS bindings serve"
    );
  });
});
