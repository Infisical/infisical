import knex from "knex";
import { afterEach, describe, expect, test, vi } from "vitest";

import { ProjectType } from "@app/db/schemas";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { IssuerType } from "@app/services/certificate-profile/certificate-profile-types";

import { certManagerExportServiceFactory } from "./cert-manager-export-service";

const config = vi.hoisted(() => ({ isCloud: false }));

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), isCloud: config.isCloud }) };
});

const ORG_ID = "org-1";
const SOURCE_PROJECT_ID = "legacy-project";
const DESTINATION_PROJECT_ID = "active-project";

const buildService = (hasDeleteProtection: boolean, overrides: Record<string, unknown> = {}) => {
  const sourceCa = {
    id: "source-ca",
    name: "root-ca",
    status: "active",
    enableDirectIssuance: false,
    hasDeleteProtection,
    internalCa: {
      id: "internal-1",
      parentCaId: null,
      type: "root",
      activeCaCertId: null,
      crlDistributionPointUrls: [],
      crlValidityDays: 7
    }
  };
  const createCa = vi.fn(async () => ({ id: "copied-ca" }));

  const service = certManagerExportServiceFactory({
    certificateAuthorityDAL: {
      transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb({})),
      find: vi.fn(async () => []),
      findWithAssociatedCa: vi.fn(async () => [sourceCa]),
      create: createCa
    },
    internalCertificateAuthorityDAL: { create: vi.fn(async () => ({})) },
    certificateAuthorityCertDAL: { find: vi.fn(async () => []), create: vi.fn() },
    certificateAuthoritySecretDAL: { find: vi.fn(async () => []), create: vi.fn() },
    certificateAuthorityCrlDAL: { findOne: vi.fn(async () => undefined), create: vi.fn() },
    certificatePolicyDAL: { find: vi.fn(async () => []) },
    certificateProfileDAL: { find: vi.fn(async () => []) },
    projectDAL: {
      findById: vi.fn(async (id: string) => ({ id, orgId: ORG_ID, type: ProjectType.CertificateManager }))
    },
    orgDAL: { findById: vi.fn(async () => ({ id: ORG_ID, defaultCertManagerProjectId: DESTINATION_PROJECT_ID })) },
    kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn(async () => "kms-key") },
    kmsKeyService: {
      decryptWithKmsKey: vi.fn(
        async () =>
          ({ cipherTextBlob }: { cipherTextBlob: Buffer }) =>
            cipherTextBlob
      ),
      encryptWithKmsKey: vi.fn(async () => ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }))
    },
    orgPermissionService: { getOrgPermission: vi.fn(async () => ({ hasRole: () => true })) },
    pkiResourceAccessService: { grantCreatorFullAccess: vi.fn(async () => undefined) },
    licenseService: new FakeLicenseService(),
    ...overrides
  } as never);

  return { service, createCa };
};

describe("cert manager export", () => {
  test.each([true, false])("copies delete protection %s onto the exported CA", async (hasDeleteProtection) => {
    const { service, createCa } = buildService(hasDeleteProtection);

    await service.exportCertManagerProject({
      sourceProjectId: SOURCE_PROJECT_ID,
      actor: { principal: { type: ActorType.USER }, org: { id: ORG_ID } } as never
    });

    expect(createCa).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: DESTINATION_PROJECT_ID, name: "root-ca", hasDeleteProtection }),
      expect.anything()
    );
  });
});

describe("cert manager export, Certificate Manager caps", () => {
  const sourcePolicies = [
    { id: "policy-1", name: "web" },
    { id: "policy-2", name: "internal" }
  ];

  const buildCapped = (
    policiesInOrgAfterExport: number,
    plan: Record<string, unknown> = { pkiCertificatePoliciesPerOrgLimit: 5 }
  ) => {
    const db = knex({ client: "pg" });
    const client = db.client as {
      acquireConnection: () => Promise<unknown>;
      releaseConnection: (connection: unknown) => Promise<unknown>;
      query: (connection: unknown, statement: unknown) => Promise<unknown>;
    };
    vi.spyOn(client, "acquireConnection").mockResolvedValue({});
    vi.spyOn(client, "releaseConnection").mockResolvedValue(undefined);
    vi.spyOn(client, "query").mockImplementation(async (_connection, statement) => ({
      ...(statement as object),
      response: { rows: [{ id: "copied-policy", count: String(policiesInOrgAfterExport) }], command: "SELECT" }
    }));
    return buildService(false, {
      certificateAuthorityDAL: {
        transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(db)),
        find: vi.fn(async () => []),
        findWithAssociatedCa: vi.fn(async () => []),
        create: vi.fn()
      },
      certificatePolicyDAL: {
        find: vi.fn(async ({ projectId }: { projectId: string }) =>
          projectId === SOURCE_PROJECT_ID ? sourcePolicies : []
        )
      },
      certificateProfileDAL: {
        find: vi.fn(async ({ projectId }: { projectId: string }) =>
          projectId === SOURCE_PROJECT_ID
            ? [{ id: "profile-1", slug: "web", issuerType: IssuerType.SELF_SIGNED, certificatePolicyId: "policy-1" }]
            : []
        )
      },
      licenseService: new FakeLicenseService().setPlan(ORG_ID, plan)
    }).service;
  };

  const exportProject = (service: ReturnType<typeof buildCapped>) =>
    service.exportCertManagerProject({
      sourceProjectId: SOURCE_PROJECT_ID,
      actor: { principal: { type: ActorType.USER }, org: { id: ORG_ID } } as never
    });

  afterEach(() => {
    config.isCloud = false;
  });

  test("refuses an export whose policies would take the organization past its cap", async () => {
    config.isCloud = true;

    await expect(exportProject(buildCapped(6))).rejects.toMatchObject({
      name: "ResourceLimitExceeded",
      details: { used: 4, adding: 2, max: 5 }
    });
  });

  test("refuses an export whose profiles would take the organization past its cap", async () => {
    config.isCloud = true;

    await expect(exportProject(buildCapped(6, { pkiCertificateProfilesPerOrgLimit: 5 }))).rejects.toMatchObject({
      name: "ResourceLimitExceeded",
      details: { used: 5, adding: 1, max: 5 }
    });
  });

  test("exports when the policies fit within the cap", async () => {
    config.isCloud = true;

    await expect(exportProject(buildCapped(5))).resolves.toMatchObject({ exportedCertificatePolicies: 2 });
  });
});
