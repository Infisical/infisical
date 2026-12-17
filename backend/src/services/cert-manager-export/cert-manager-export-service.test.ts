import { describe, expect, test, vi } from "vitest";

import { ProjectType } from "@app/db/schemas";
import { ActorType } from "@app/lib/auth/actor-types";

import { certManagerExportServiceFactory } from "./cert-manager-export-service";

const ORG_ID = "org-1";
const SOURCE_PROJECT_ID = "legacy-project";
const DESTINATION_PROJECT_ID = "active-project";

const buildService = (hasDeleteProtection: boolean) => {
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
    pkiResourceAccessService: { grantCreatorFullAccess: vi.fn(async () => undefined) }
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
