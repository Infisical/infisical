/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as x509 from "@peculiar/x509";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { InstanceType, TPlanFeatures } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  ProjectPermissionCertificateActions,
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { EventType, UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { TPkiAcmeAccountDALFactory } from "@app/ee/services/pki-acme/pki-acme-account-dal";
import { CertificateSource } from "@app/ee/services/pki-discovery/pki-discovery-types";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { extractAlgorithmsFromCSR, parseCsr } from "@app/lib/certificates/csr";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { TCertificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import { CaStatus, CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { TInternalCertificateAuthorityServiceFactory } from "@app/services/certificate-authority/internal/internal-certificate-authority-service";
import {
  CertExtendedKeyUsageType,
  CertificateIssuanceOperation,
  CertIncludeType,
  CertKeyUsageType,
  CertSubjectAlternativeNameType,
  CertSubjectAttributeType
} from "@app/services/certificate-common/certificate-constants";
import { RequestReference } from "@app/services/certificate-policy/certificate-policy-fns";
import { TCertificatePolicyServiceFactory } from "@app/services/certificate-policy/certificate-policy-service";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { EnrollmentType, IssuerType } from "@app/services/certificate-profile/certificate-profile-types";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { TCertificateSecretDALFactory } from "@app/services/certificate/certificate-secret-dal";
import { CertKeyAlgorithm, CertSignatureAlgorithm, CertStatus } from "@app/services/certificate/certificate-types";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { ApprovalPolicyType, CertRequestPolicyOperation } from "../approval-policy/approval-policy-enums";
import { CertificateChangeVia } from "../certificate-common/certificate-change-attribution";
import {
  assertCompositeCsrSignature,
  assertCsrKeyIssuable,
  buildSubjectOverrideForCsr,
  extractCertificateRequestFromCSR,
  extractCsrEncodedNames
} from "../certificate-common/certificate-csr-utils";
import { encodeCustomExtensionValue } from "../certificate-common/certificate-extension-fns";
import { buildCertificateQuotaKey } from "../certificate-common/certificate-quota-key";
import { RenewalAwaitingApprovalError } from "../certificate-request/certificate-request-approval-fns";
import { CertificateRequestStatus } from "../certificate-request/certificate-request-types";
import { certificateV3ServiceFactory, TCertificateV3ServiceFactory } from "./certificate-v3-service";
import { CertificateRenewalKeySource } from "./certificate-v3-types";

vi.mock("../certificate-common/certificate-csr-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../certificate-common/certificate-csr-utils")>();
  return {
    assertCsrKeyIssuable: vi.fn(),
    assertCompositeCsrSignature: vi.fn(),
    extractCertificateRequestFromCSR: vi.fn(),
    extractCsrEncodedNames: vi.fn(),
    buildSubjectOverrideForCsr: vi.fn(),
    extractEncodedNames: actual.extractEncodedNames,
    extractSubjectAltNames: actual.extractSubjectAltNames
  };
});

vi.mock("@app/lib/certificates/csr", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/certificates/csr")>();
  return {
    ...actual,
    parseCsr: vi.fn(),
    extractAlgorithmsFromCSR: vi.fn()
  };
});

vi.mock("@peculiar/x509", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@peculiar/x509")>();
  return {
    ...actual,
    Pkcs10CertificateRequest: vi.fn().mockImplementation(() => ({
      subject: "CN=test.example.com"
    }))
  };
});

vi.mock("../certificate-authority/certificate-authority-fns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../certificate-authority/certificate-authority-fns")>();
  return {
    ...actual,
    assertCaInProfileProject: vi.fn()
  };
});

const config = vi.hoisted(() => ({ isCloud: false }));

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), isCloud: config.isCloud }) };
});

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const approvalRequester = {
  actorType: ActorType.USER,
  actorId: "user-requester",
  via: CertificateChangeVia.ApprovalRequest
};

describe("CertificateV3Service", () => {
  const mockGetRequiredSignatureAlgorithm = vi.fn().mockResolvedValue(undefined);
  const mockGetProfileById = vi.fn();
  let service: TCertificateV3ServiceFactory;
  let licenseService: FakeLicenseService;

  const mockTelemetryService = {
    sendPostHogEvents: vi.fn().mockResolvedValue(undefined)
  };

  const mockAuditLogService = {
    createCollapsedAuditLog: vi.fn().mockResolvedValue(undefined)
  };

  const mockResourceMetadataDAL = {
    insertMany: vi.fn().mockResolvedValue([]),
    delete: vi.fn().mockResolvedValue([]),
    find: vi.fn().mockResolvedValue([])
  };

  const mockCertificateDAL: Pick<
    TCertificateDALFactory,
    | "findOne"
    | "findById"
    | "findByIdForUpdate"
    | "findByIdForShare"
    | "updateById"
    | "transaction"
    | "create"
    | "find"
    | "getRequestEnrollmentTypeByCertId"
    | "getOriginatingRequestByCertId"
    | "hasRenewalAwaitingApproval"
    | "canRenewFromCsr"
    | "findCertificatesMatchingSyncFilters"
    | "findActiveCertificatesByIds"
    | "countByApplication"
    | "countByProfileWithoutApplication"
    | "primaryNode"
  > = {
    findOne: vi.fn(),
    findById: vi.fn(),
    findByIdForUpdate: vi.fn(),
    findByIdForShare: vi.fn(),
    findCertificatesMatchingSyncFilters: vi.fn().mockResolvedValue([]),
    findActiveCertificatesByIds: vi.fn().mockResolvedValue([]),
    updateById: vi.fn(),
    getRequestEnrollmentTypeByCertId: vi.fn().mockResolvedValue(null),
    getOriginatingRequestByCertId: vi.fn().mockResolvedValue({ enrollmentType: null, csr: null }),
    hasRenewalAwaitingApproval: vi.fn().mockResolvedValue(false),
    canRenewFromCsr: vi.fn().mockResolvedValue(false),
    countByApplication: vi.fn().mockResolvedValue(0),
    countByProfileWithoutApplication: vi.fn().mockResolvedValue(0),
    primaryNode: vi.fn(),
    create: vi.fn().mockResolvedValue({
      id: "new-cert-id",
      serialNumber: "123456789",
      friendlyName: "Test Certificate",
      commonName: "test.example.com",
      status: "ACTIVE",
      source: "issued",
      keySource: "infisical",
      quotaKey: "a".repeat(64),
      orderId: "00000000-0000-0000-0000-000000000000"
    }),
    transaction: vi.fn().mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
      const mockTx = {};
      return callback(mockTx);
    }),
    find: vi.fn().mockResolvedValue([])
  };

  const mockCertificateSecretDAL: Pick<TCertificateSecretDALFactory, "findOne" | "create"> = {
    findOne: vi.fn(),
    create: vi.fn()
  };

  const mockCertificateAuthorityDAL: Pick<
    TCertificateAuthorityDALFactory,
    "findByIdWithAssociatedCa" | "create" | "updateById" | "findById" | "transaction" | "findWithAssociatedCa"
  > = {
    findByIdWithAssociatedCa: vi.fn(),
    create: vi.fn().mockResolvedValue({ id: "ca-123" }),
    updateById: vi.fn().mockResolvedValue({ id: "ca-123" }),
    findById: vi.fn().mockResolvedValue({ id: "ca-123" }),
    findWithAssociatedCa: vi.fn().mockResolvedValue([]),
    transaction: vi.fn().mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
      const mockTx = {};
      return callback(mockTx);
    })
  };

  const mockCertificateProfileDAL: Pick<TCertificateProfileDALFactory, "findByIdWithConfigs" | "findById"> = {
    findByIdWithConfigs: vi.fn(),
    findById: vi.fn()
  };

  const mockCertificatePolicyService: Pick<
    TCertificatePolicyServiceFactory,
    "validateCertificateRequest" | "validateRequestAgainstPolicy" | "getPolicyById"
  > = {
    validateCertificateRequest: vi.fn(),
    validateRequestAgainstPolicy: vi.fn().mockReturnValue({ isValid: true, errors: [] }),
    getPolicyById: vi.fn()
  };

  const mockAcmeAccountDAL: Pick<TPkiAcmeAccountDALFactory, "findById"> = {
    findById: vi.fn()
  };

  const mockKmsKeyService = {
    generateKmsKey: vi.fn(),
    encryptWithKmsKey: vi.fn(),
    decryptWithKmsKey: vi.fn()
  };

  const mockInternalCaService: Pick<TInternalCertificateAuthorityServiceFactory, "signCertFromCa" | "issueCertFromCa"> =
    {
      signCertFromCa: vi.fn(),
      issueCertFromCa: vi.fn()
    };

  // issueCertFromCa persists in its own transaction and passes the new row to onPersisted. Here that row is
  // whatever certificateDAL.findById returns for the issued id.
  const mockIssueCertFromCaResult = (result: { certificateId?: string; [key: string]: unknown }) =>
    vi.mocked(mockInternalCaService.issueCertFromCa).mockImplementation((async (dto: any) => {
      await dto.onPersisted?.(await mockCertificateDAL.findById(result.certificateId as string), {});
      return result;
    }) as any);

  const mockApplicationPermissionService = { getApplicationPermission: vi.fn() };

  const mockCertManagerService = {
    resolveRootOrgId: vi.fn(async (id: string) => id),
    countActiveCertificateQuota: vi.fn(async () => ({ total: 0, wildcard: 0 })),
    getCertificateQuotaKeyStatus: vi.fn((orgId: string | undefined, quotaKey: string) =>
      Promise.resolve({ isActive: Boolean(orgId && quotaKey && false), hasWildcard: false })
    ),
    getPkiUsageByRootOrg: vi.fn(async () => [])
  };

  const mockKeyStore = {
    getItem: vi.fn(async () => null),
    setItemWithExpiry: vi.fn(async () => "OK" as const),
    deleteItem: vi.fn(async () => 1)
  };

  const mockCertificateIssuanceQueue = {
    queueCertificateIssuance: vi.fn()
  };

  const mockCertificateBodyDAL = {
    create: vi.fn(),
    findOne: vi.fn()
  };

  const mockCertificateRequestService = {
    createCertificateRequest: vi.fn()
  };

  const mockApprovalPolicyDAL = {
    findByProjectId: vi.fn(),
    findStepsByPolicyId: vi.fn()
  };

  const mockCertificateRequestDAL = {
    updateById: vi.fn(),
    findById: vi.fn(),
    create: vi.fn(),
    transaction: vi.fn(),
    transitionFromPending: vi.fn(),
    attachCertificate: vi.fn(),
    countPendingInOrgTree: vi.fn().mockResolvedValue(0)
  };

  const mockApprovalPolicyService = {
    createRequestFromPolicy: vi.fn(),
    matchPolicy: vi.fn()
  };

  const mockActorContext = {
    actor: {
      principal: { type: ActorType.USER, id: "user-123", authMethod: AuthMethod.EMAIL },
      org: { id: "org-123", rootOrgId: "org-123", parentOrgId: "org-123" },
      audit: { origin: () => ({}) }
    } as unknown as TActorContext
  };

  const mockIdentityActorContext = {
    actor: {
      principal: { type: ActorType.IDENTITY, id: "identity-123", authMethod: null },
      org: { id: "org-123", rootOrgId: "org-123", parentOrgId: "org-123" },
      audit: { origin: () => ({}) }
    } as unknown as TActorContext
  };

  const allowAll = Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] });
  const mockProjectPermissionService = { getProjectPermission: vi.fn() };

  beforeEach(() => {
    // Reset all mocks before each test
    vi.resetAllMocks();
    // These are shared across tests rather than rebuilt per test, so resetAllMocks strips their
    // implementations and they have to be re-established here.
    mockCertManagerService.resolveRootOrgId.mockImplementation(async (id: string) => id);
    mockCertManagerService.countActiveCertificateQuota.mockResolvedValue({ total: 0, wildcard: 0 });
    mockCertManagerService.getCertificateQuotaKeyStatus.mockResolvedValue({ isActive: false, hasWildcard: false });
    mockKeyStore.getItem.mockResolvedValue(null);
    mockKeyStore.setItemWithExpiry.mockResolvedValue("OK" as const);
    mockKeyStore.deleteItem.mockResolvedValue(1);
    mockKmsKeyService.generateKmsKey.mockResolvedValue("kms-key-123");
    mockKmsKeyService.encryptWithKmsKey.mockResolvedValue(vi.fn().mockResolvedValue(Buffer.from("encrypted")));
    mockKmsKeyService.decryptWithKmsKey.mockResolvedValue(vi.fn().mockResolvedValue(Buffer.from("decrypted")));
    licenseService = new FakeLicenseService();
    licenseService.instance = { ...licenseService.instance, instanceType: InstanceType.OnPrem };
    licenseService.defaultPlan = { ...licenseService.defaultPlan, pkiPqc: true };
    vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
      const mockTx = {};
      return callback(mockTx);
    });
    vi.mocked(mockCertificateDAL.findByIdForUpdate).mockImplementation((id: string) => mockCertificateDAL.findById(id));
    vi.mocked(mockCertificateDAL.getRequestEnrollmentTypeByCertId).mockResolvedValue(null);
    vi.mocked(mockCertificateDAL.getOriginatingRequestByCertId).mockResolvedValue({
      enrollmentType: null,
      csr: null,
      exists: true,
      commonName: null,
      organization: null,
      organizationalUnit: null,
      country: null,
      state: null,
      locality: null,
      domainComponents: null,
      altNames: null,
      keyUsages: null,
      extendedKeyUsages: null,
      customExtensions: null,
      keyAlgorithm: null,
      signatureAlgorithm: null
    });

    mockCertificateIssuanceQueue.queueCertificateIssuance.mockResolvedValue(undefined);
    mockCertificateRequestService.createCertificateRequest.mockResolvedValue({ id: "cert-req-123" });
    mockApprovalPolicyDAL.findByProjectId.mockResolvedValue([]);
    mockApprovalPolicyDAL.findStepsByPolicyId.mockResolvedValue([]);
    mockCertificateRequestDAL.updateById.mockResolvedValue({ id: "cert-req-123" });
    mockCertificateRequestDAL.findById.mockResolvedValue({ id: "cert-req-123" });
    mockCertificateRequestDAL.create.mockResolvedValue({ id: "cert-req-123", createdAt: new Date() });
    mockCertificateRequestDAL.transitionFromPending.mockResolvedValue({ id: "cert-req-123" });
    mockCertificateRequestDAL.attachCertificate.mockResolvedValue({ id: "cert-req-123" });
    mockApprovalPolicyService.matchPolicy.mockResolvedValue(null);
    mockApprovalPolicyService.createRequestFromPolicy.mockResolvedValue({
      request: { id: "approval-req-123", steps: [{ id: "step-1", stepNumber: 1, approvers: [] }] },
      notifyApprovers: vi.fn().mockResolvedValue(undefined)
    });

    mockProjectPermissionService.getProjectPermission.mockResolvedValue(allowAll);
    mockApplicationPermissionService.getApplicationPermission.mockResolvedValue(allowAll);

    vi.mocked(extractCertificateRequestFromCSR).mockReturnValue({
      commonName: "test.example.com",
      keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE],
      extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH]
    });

    vi.mocked(extractAlgorithmsFromCSR).mockReturnValue({
      keyAlgorithm: "RSA_2048" as any,
      signatureAlgorithm: "RSA-SHA256" as any
    });

    mockResourceMetadataDAL.insertMany.mockResolvedValue([]);
    mockResourceMetadataDAL.delete.mockResolvedValue([]);
    mockResourceMetadataDAL.find.mockResolvedValue([]);
    service = certificateV3ServiceFactory({
      certificateAlertEventEmitter: { emit: vi.fn() },
      certificateDAL: mockCertificateDAL,
      certificateSecretDAL: mockCertificateSecretDAL,
      certificateAuthorityDAL: mockCertificateAuthorityDAL,
      certificateProfileDAL: {
        ...mockCertificateProfileDAL,
        // Profiles in these tests belong to the actor's organization unless a test sets project itself.
        findByIdWithConfigs: async (id: string) => {
          const profile = await mockCertificateProfileDAL.findByIdWithConfigs(id);
          return profile && { project: { id: profile.projectId, orgId: "org-123" }, ...profile };
        }
      },
      certificatePolicyService: mockCertificatePolicyService,
      certificateProfileService: { getProfileById: mockGetProfileById },
      acmeAccountDAL: mockAcmeAccountDAL,
      internalCaService: mockInternalCaService,
      caKeySourceService: { getRequiredSignatureAlgorithm: mockGetRequiredSignatureAlgorithm },
      projectPermissionService: mockProjectPermissionService as never,
      applicationPermissionService: mockApplicationPermissionService as never,
      certificateSyncDAL: {
        findPkiSyncIdsByCertificateId: vi.fn().mockResolvedValue([]),
        addCertificates: vi.fn().mockResolvedValue([]),
        findByPkiSyncAndCertificate: vi.fn().mockResolvedValue(null),
        updateSyncMetadata: vi.fn().mockResolvedValue(null),
        clearSyncMetadataFlag: vi.fn().mockResolvedValue(undefined),
        primaryNode: vi.fn()
      },
      pkiSyncDAL: {
        find: vi.fn().mockResolvedValue([])
      },
      pkiSyncQueue: {
        queuePkiSyncSyncCertificatesById: vi.fn().mockResolvedValue(undefined),
        queuePkiSyncLinkMatchingCertificates: vi.fn().mockResolvedValue(undefined)
      },
      certificateBodyDAL: mockCertificateBodyDAL,
      kmsDataKeyService: {
        getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-key-123"),
        createCipherPairWithDataKey: vi.fn().mockResolvedValue({
          cipherTextBlob: Buffer.from("encrypted"),
          plainTextKey: Buffer.from("plainkey")
        })
      } as never,
      kmsKeyService: mockKmsKeyService as never,
      projectDAL: {
        findOne: vi.fn().mockResolvedValue({ id: "project-123" }),
        findById: vi.fn().mockResolvedValue({ id: "project-123", orgId: "org-123" }),
        updateById: vi.fn().mockResolvedValue({ id: "project-123" }),
        transaction: vi.fn().mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
          const mockTx = {};
          return callback(mockTx);
        })
      } as any,
      certificateIssuanceQueue: mockCertificateIssuanceQueue,
      certificateRequestService: mockCertificateRequestService,
      approvalPolicyDAL: mockApprovalPolicyDAL,
      certificateRequestDAL: mockCertificateRequestDAL,
      userDAL: {
        findById: vi.fn().mockResolvedValue({ id: "user-123" })
      },
      machineIdentityService: {
        findById: vi.fn().mockResolvedValue({
          name: "test-identity",
          toJSON: () => ({ id: "identity-123", name: "test-identity" })
        })
      },
      approvalPolicyService: mockApprovalPolicyService,
      resourceMetadataDAL: mockResourceMetadataDAL,
      pkiApplicationProfileDAL: {
        findAllByProfileId: vi.fn().mockResolvedValue([]),
        findOneByApplicationAndProfile: vi.fn().mockResolvedValue(undefined)
      } as never,
      pkiApplicationDAL: {
        findById: vi.fn().mockResolvedValue(undefined)
      } as never,
      apiEnrollmentConfigDAL: {
        findById: vi.fn().mockResolvedValue(undefined)
      },
      certManagerService: mockCertManagerService,
      keyStore: mockKeyStore,
      licenseService,
      telemetryService: mockTelemetryService,
      auditLogService: mockAuditLogService
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks(); // Ensure static method mocks are properly restored
  });

  describe("issueCertificateFromProfile", () => {
    const mockCertificateRequest = {
      commonName: "test.example.com",
      keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE],
      extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
      validity: { ttl: "30d" },
      signatureAlgorithm: "RSA-SHA256",
      keyAlgorithm: "RSA_2048"
    };

    it("should issue certificate successfully for API enrollment profile", async () => {
      const profileId = "profile-123";
      const mockProfile = {
        id: profileId,
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        createdAt: new Date(),
        updatedAt: new Date(),
        slug: "test-profile",
        description: "Test profile",
        apiConfigId: "api-config-legacy"
      };

      const mockCA = {
        id: "ca-123",
        projectId: "project-123",
        externalCa: undefined,
        internalCa: {
          id: "internal-ca-123",
          parentCaId: null,
          type: "ROOT",
          friendlyName: "Test CA",
          organization: "Test Org",
          ou: "Test OU",
          country: "US",
          province: "CA",
          locality: "SF",
          commonName: "Test CA",
          dn: "CN=Test CA",
          serialNumber: "123",
          maxPathLength: null,
          keyAlgorithm: "RSA_2048",
          notBefore: undefined,
          notAfter: undefined,
          activeCaCertId: "cert-123",
          caId: "ca-123",
          crlDistributionPointUrls: [],
          disableManagedCrlDistributionPointUrl: false,
          isOcspEnabled: false,
          ocspGeneration: 0,
          crlValidityDays: 7
        },
        name: "Test CA",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        enableDirectIssuance: true,
        hasDeleteProtection: false
      };

      const mockPolicy = {
        id: "policy-123",
        name: "Test Policy",
        createdAt: new Date(),
        updatedAt: new Date(),
        allowWildcardCertificates: true,
        projectId: "project-123",
        description: "Test policy",
        signatureAlgorithm: { defaultAlgorithm: "RSA-SHA256" },
        keyAlgorithm: { defaultKeyType: "RSA_2048" },
        attributes: [
          {
            type: CertSubjectAttributeType.COMMON_NAME,
            include: CertIncludeType.OPTIONAL,
            value: ["example.com"]
          }
        ]
      };

      const mockCertificateResult = {
        certificate: "cert",
        certificateChain: "chain",
        issuingCaCertificate: "issuing-ca",
        privateKey: "key",
        serialNumber: "123456",
        certificateId: "cert-1",
        commonName: "test.example.com",
        ca: {
          id: "ca-123",
          projectId: "project-123",
          name: "Test CA",
          status: "ACTIVE",
          createdAt: new Date(),
          updatedAt: new Date(),
          enableDirectIssuance: true,
          hasDeleteProtection: false,
          externalCa: undefined,
          internalCa: {
            id: "internal-ca-123",
            parentCaId: null,
            type: "ROOT",
            friendlyName: "Test CA",
            organization: "Test Org",
            ou: "Test OU",
            country: "US",
            province: "CA",
            locality: "SF",
            commonName: "Test CA",
            dn: "CN=Test CA",
            serialNumber: "123",
            maxPathLength: null,
            keyAlgorithm: "RSA_2048",
            notBefore: null,
            notAfter: null,
            activeCaCertId: "cert-123",
            caId: "ca-123",
            crlDistributionPointUrls: [],
            disableManagedCrlDistributionPointUrl: false,
            isOcspEnabled: false,
            ocspGeneration: 0,
            crlValidityDays: 7
          }
        }
      };

      const mockCertRecord = {
        id: "cert-123",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-123",
        commonName: "test.example.com",
        friendlyName: "Test Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        revokedAt: null,
        revokedBy: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      };

      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
      mockIssueCertFromCaResult(mockCertificateResult as any);
      vi.mocked(mockCertificateDAL.findOne).mockResolvedValue(mockCertRecord);
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockCertRecord);
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockCertRecord);

      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        return callback(undefined as any);
      });

      const result = await service.issueCertificateFromProfile({
        profileId,
        certificateRequest: mockCertificateRequest,
        ...mockActorContext
      });

      expect(result).toHaveProperty("certificate");
      expect(result).toHaveProperty("issuingCaCertificate");
      expect(result).toHaveProperty("certificateChain");
      expect(result).toHaveProperty("privateKey");
      expect(result).toHaveProperty("serialNumber", "123456");
      expect(result).toHaveProperty("certificateId", "cert-123");

      expect(mockTelemetryService.sendPostHogEvents).toHaveBeenCalledWith(
        expect.objectContaining({
          event: PostHogEventTypes.IssueCert,
          properties: expect.objectContaining({
            profileId,
            projectId: "project-123",
            enrollmentType: EnrollmentType.API,
            operation: CertificateIssuanceOperation.ISSUE
          })
        })
      );
    });

    it("refuses an encryption key usage on a request that inherits its composite CA's key", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        slug: "test-profile",
        apiConfigId: "api-config-legacy"
      } as never);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
        id: "ca-123",
        projectId: "project-123",
        name: "Composite CA",
        internalCa: { keyAlgorithm: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512 }
      } as never);

      await expect(
        service.issueCertificateFromProfile({
          profileId: "profile-123",
          certificateRequest: {
            commonName: "test.example.com",
            keyUsages: [CertKeyUsageType.KEY_ENCIPHERMENT],
            validity: { ttl: "30d" }
          },
          ...mockActorContext
        })
      ).rejects.toThrow(
        /Key usages key_encipherment aren't valid for a \S+ key, because post-quantum and composite keys can only sign\. Request an RSA key, or remove those key usages\./
      );
      expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
    });

    it("refuses a self-signed composite key with a different signature algorithm before any approval hold", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.SELF_SIGNED,
        caId: null,
        certificatePolicyId: "policy-123",
        slug: "test-profile",
        apiConfigId: "api-config-legacy"
      } as never);

      await expect(
        service.issueCertificateFromProfile({
          profileId: "profile-123",
          certificateRequest: {
            commonName: "test.example.com",
            keyAlgorithm: CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512,
            signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA256,
            validity: { ttl: "30d" }
          },
          ...mockActorContext
        })
      ).rejects.toThrow("own MLDSA65-RSA3072-PSS-SHA512 key, which can't produce a RSA-SHA256 signature");
    });

    it("gives a self-signed composite default signature with no key algorithm the same-named key", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.SELF_SIGNED,
        caId: null,
        certificatePolicyId: "policy-123",
        slug: "test-profile",
        apiConfigId: "api-config-legacy",
        defaults: {
          signatureAlgorithm: CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512
        }
      } as never);
      vi.mocked(mockApprovalPolicyService.matchPolicy).mockResolvedValue({
        id: "approval-policy-1"
      } as never);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({ id: "policy-123" } as never);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: false,
        errors: ["stop after policy validation"]
      } as never);

      await expect(
        service.issueCertificateFromProfile({
          profileId: "profile-123",
          certificateRequest: {
            commonName: "test.example.com",
            validity: { ttl: "30d" }
          },
          ...mockActorContext
        })
      ).rejects.toThrow("stop after policy validation");
      expect(mockCertificatePolicyService.validateCertificateRequest).toHaveBeenCalledWith(
        "policy-123",
        expect.objectContaining({
          keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
          signatureAlgorithm: CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512
        }),
        expect.anything()
      );
    });

    it("resolves the composite signature algorithm before policy validation on a self-signed approval request", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.SELF_SIGNED,
        caId: null,
        certificatePolicyId: "policy-123",
        slug: "test-profile",
        apiConfigId: "api-config-legacy"
      } as never);
      vi.mocked(mockApprovalPolicyService.matchPolicy).mockResolvedValue({
        id: "approval-policy-1"
      } as never);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({
        id: "policy-123"
      } as never);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: false,
        errors: ["Signature algorithm not allowed"]
      } as never);

      await expect(
        service.issueCertificateFromProfile({
          profileId: "profile-123",
          certificateRequest: {
            commonName: "test.example.com",
            keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
            validity: { ttl: "30d" }
          },
          ...mockActorContext
        })
      ).rejects.toThrow("Signature algorithm not allowed");
      expect(mockCertificatePolicyService.validateCertificateRequest).toHaveBeenCalledWith(
        "policy-123",
        expect.objectContaining({
          signatureAlgorithm: CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512
        }),
        expect.anything()
      );
      expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
    });

    it("refuses an approval request without a key algorithm when the policy restricts key algorithms", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        slug: "test-profile",
        apiConfigId: "api-config-legacy"
      } as never);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
        id: "ca-123",
        projectId: "project-123",
        name: "Composite CA",
        internalCa: { keyAlgorithm: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512 }
      } as never);
      vi.mocked(mockApprovalPolicyService.matchPolicy).mockResolvedValue({
        id: "approval-policy-1"
      } as never);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({
        id: "policy-123",
        algorithms: { keyAlgorithm: ["RSA-2048"] }
      } as never);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: []
      } as never);

      await expect(
        service.issueCertificateFromProfile({
          profileId: "profile-123",
          certificateRequest: {
            commonName: "test.example.com",
            validity: { ttl: "30d" }
          },
          ...mockActorContext
        })
      ).rejects.toThrow("The certificate policy restricts key algorithms, so the request must set one");
      expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
    });

    it("refuses an approval request whose signature algorithm the composite CA can't sign with, before holding it", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        slug: "test-profile",
        apiConfigId: "api-config-legacy"
      } as never);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
        id: "ca-123",
        projectId: "project-123",
        name: "Composite CA",
        internalCa: { keyAlgorithm: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512 }
      } as never);
      vi.mocked(mockApprovalPolicyService.matchPolicy).mockResolvedValue({
        id: "approval-policy-1"
      } as never);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({ id: "policy-123" } as never);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: []
      } as never);

      await expect(
        service.issueCertificateFromProfile({
          profileId: "profile-123",
          certificateRequest: {
            commonName: "test.example.com",
            keyAlgorithm: CertKeyAlgorithm.RSA_2048,
            signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA256,
            validity: { ttl: "30d" }
          },
          ...mockActorContext
        })
      ).rejects.toThrow(
        "Requested signature algorithm RSA-SHA256 does not match CA key algorithm MLDSA87-ECDSA-P384-SHA512"
      );
      expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
      expect(mockCertificateRequestDAL.transaction).not.toHaveBeenCalled();
    });

    describe("read-private-key permission scoping", () => {
      const profileId = "profile-123";

      const mockProfile = {
        id: profileId,
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        createdAt: new Date(),
        updatedAt: new Date(),
        slug: "test-profile",
        description: "Test profile",
        apiConfigId: "api-config-legacy"
      };

      const mockCA = {
        id: "ca-123",
        projectId: "project-123",
        externalCa: undefined,
        internalCa: {
          id: "internal-ca-123",
          parentCaId: null,
          type: "ROOT",
          friendlyName: "Test CA",
          organization: "Test Org",
          ou: "Test OU",
          country: "US",
          province: "CA",
          locality: "SF",
          commonName: "Test CA",
          dn: "CN=Test CA",
          serialNumber: "123",
          maxPathLength: null,
          keyAlgorithm: "RSA_2048",
          notBefore: undefined,
          notAfter: undefined,
          activeCaCertId: "cert-123",
          caId: "ca-123",
          crlDistributionPointUrls: [],
          disableManagedCrlDistributionPointUrl: false,
          isOcspEnabled: false,
          ocspGeneration: 0,
          crlValidityDays: 7
        },
        name: "Test CA",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        enableDirectIssuance: true,
        hasDeleteProtection: false
      };

      const mockPolicy = {
        id: "policy-123",
        name: "Test Policy",
        createdAt: new Date(),
        updatedAt: new Date(),
        allowWildcardCertificates: true,
        projectId: "project-123",
        description: "Test policy",
        signatureAlgorithm: { defaultAlgorithm: "RSA-SHA256" },
        keyAlgorithm: { defaultKeyType: "RSA_2048" },
        attributes: [
          {
            type: CertSubjectAttributeType.COMMON_NAME,
            include: CertIncludeType.OPTIONAL,
            value: ["example.com"]
          }
        ]
      };

      const mockCertificateResult = {
        certificate: "cert",
        certificateChain: "chain",
        issuingCaCertificate: "issuing-ca",
        privateKey: "key",
        serialNumber: "123456",
        certificateId: "cert-1",
        commonName: "test.example.com"
      };

      const mockCertRecord = {
        id: "cert-123",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-123",
        commonName: "test.example.com",
        friendlyName: "Test Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        revokedAt: null,
        revokedBy: null,
        source: "issued",
        keySource: "infisical"
      };

      // Return a real ability so the read-private-key check is evaluated against the certificate subject
      // rather than a mocked boolean.
      const grantPermission = (rules: any) => {
        mockProjectPermissionService.getProjectPermission.mockResolvedValue(
          Permission.fromRules({
            rules: [
              ...rules,
              {
                action: ProjectPermissionCertificateProfileActions.IssueCert,
                subject: ProjectPermissionSub.CertificateProfiles
              }
            ]
          })
        );
      };

      beforeEach(() => {
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile as any);
        vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
          isValid: true,
          errors: [],
          warnings: []
        });
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA as any);
        vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy as any);
        mockIssueCertFromCaResult(mockCertificateResult as any);
        vi.mocked(mockCertificateDAL.findOne).mockResolvedValue(mockCertRecord as any);
        vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockCertRecord as any);
        vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockCertRecord as any);
        vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
          callback(undefined as any)
        );
      });

      it("returns the private key when read-private-key is granted unconditionally", async () => {
        grantPermission([
          { action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates },
          { action: ProjectPermissionCertificateActions.ReadPrivateKey, subject: ProjectPermissionSub.Certificates }
        ]);

        const result = await service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        });

        expect(result.privateKey).toBeDefined();
      });

      it("omits the private key when read-private-key is granted only for a non-matching certificate subject", async () => {
        grantPermission([
          { action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates },
          {
            action: ProjectPermissionCertificateActions.ReadPrivateKey,
            subject: ProjectPermissionSub.Certificates,
            conditions: { commonName: "not-the-issued-name.invalid" }
          }
        ]);

        const result = await service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        });

        expect(result.privateKey).toBeUndefined();
      });

      it("returns the private key when the read-private-key condition matches the issued certificate subject", async () => {
        grantPermission([
          { action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates },
          {
            action: ProjectPermissionCertificateActions.ReadPrivateKey,
            subject: ProjectPermissionSub.Certificates,
            conditions: { commonName: "test.example.com" }
          }
        ]);

        const result = await service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        });

        expect(result.privateKey).toBeDefined();
      });

      it("returns the private key when a read-private-key condition on a non-common-name field matches", async () => {
        grantPermission([
          { action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates },
          {
            action: ProjectPermissionCertificateActions.ReadPrivateKey,
            subject: ProjectPermissionSub.Certificates,
            conditions: { status: "ACTIVE" }
          }
        ]);

        const result = await service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        });

        expect(result.privateKey).toBeDefined();
      });

      it("omits the private key when a read-private-key condition on a non-common-name field excludes the certificate", async () => {
        grantPermission([
          { action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates },
          {
            action: ProjectPermissionCertificateActions.ReadPrivateKey,
            subject: ProjectPermissionSub.Certificates,
            conditions: { status: { $ne: "ACTIVE" } }
          }
        ]);

        const result = await service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        });

        expect(result.privateKey).toBeUndefined();
      });
    });

    // Exercises the self-signed issuance branch (real key generation), which passes a different
    // certificate record (certificateData) into the same permission subject as the CA branch.
    describe("read-private-key permission scoping (self-signed issuance)", () => {
      const profileId = "self-signed-profile-123";

      const mockProfile = {
        id: profileId,
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.SELF_SIGNED,
        caId: null,
        certificatePolicyId: "policy-123",
        createdAt: new Date(),
        updatedAt: new Date(),
        slug: "self-signed-profile",
        description: "Self-signed profile",
        apiConfigId: "api-config-legacy"
      };

      const mockPolicy = {
        id: "policy-123",
        name: "Test Policy",
        createdAt: new Date(),
        updatedAt: new Date(),
        allowWildcardCertificates: true,
        projectId: "project-123",
        description: "Test policy",
        signatureAlgorithm: { defaultAlgorithm: "RSA-SHA256" },
        keyAlgorithm: { defaultKeyType: "RSA_2048" },
        attributes: [
          {
            type: CertSubjectAttributeType.COMMON_NAME,
            include: CertIncludeType.OPTIONAL,
            value: ["example.com"]
          }
        ]
      };

      const mockCertRecord = {
        id: "cert-123",
        serialNumber: "123456",
        status: "ACTIVE",
        commonName: "test.example.com",
        friendlyName: "Test Cert",
        altNames: "",
        projectId: "project-123",
        caId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        notBefore: new Date(),
        notAfter: new Date(),
        source: "issued",
        keySource: "infisical"
      };

      const grantPermission = (rules: any) => {
        mockProjectPermissionService.getProjectPermission.mockResolvedValue(
          Permission.fromRules({
            rules: [
              ...rules,
              {
                action: ProjectPermissionCertificateProfileActions.IssueCert,
                subject: ProjectPermissionSub.CertificateProfiles
              }
            ]
          })
        );
      };

      beforeEach(() => {
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile as any);
        vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
          isValid: true,
          errors: [],
          warnings: []
        });
        vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy as any);
        vi.mocked(mockCertificateDAL.create).mockResolvedValue(mockCertRecord as any);
        vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockCertRecord as any);
        vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
          callback(undefined as any)
        );
      });

      it("returns the private key when read-private-key is granted unconditionally", async () => {
        grantPermission([
          { action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates },
          { action: ProjectPermissionCertificateActions.ReadPrivateKey, subject: ProjectPermissionSub.Certificates }
        ]);

        const result = await service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        });

        expect(result.privateKey).toBeDefined();
      });

      it("omits the private key when the read-private-key condition does not match the issued certificate", async () => {
        grantPermission([
          { action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates },
          {
            action: ProjectPermissionCertificateActions.ReadPrivateKey,
            subject: ProjectPermissionSub.Certificates,
            conditions: { commonName: "not-the-issued-name.invalid" }
          }
        ]);

        const result = await service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        });

        expect(result.privateKey).toBeUndefined();
      });

      it("returns the private key when the read-private-key condition matches the issued certificate", async () => {
        grantPermission([
          { action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates },
          {
            action: ProjectPermissionCertificateActions.ReadPrivateKey,
            subject: ProjectPermissionSub.Certificates,
            conditions: { commonName: "test.example.com" }
          }
        ]);

        const result = await service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        });

        expect(result.privateKey).toBeDefined();
      });
    });

    it("should correctly map camelCase key usages to snake_case before validation", async () => {
      const profileId = "profile-123";
      const mockProfile = {
        id: profileId,
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        createdAt: new Date(),
        updatedAt: new Date(),
        slug: "test-profile-camel",
        description: "Test camelCase profile",
        estConfigId: null,
        apiConfigId: "api-config-legacy"
      };

      const mockCA = {
        id: "ca-123",
        projectId: "project-123",
        externalCa: undefined,
        internalCa: {
          id: "internal-ca-123",
          parentCaId: null,
          type: "ROOT",
          friendlyName: "Test CA",
          organization: "Test Org",
          ou: "Test OU",
          country: "US",
          province: "CA",
          locality: "SF",
          commonName: "Test CA",
          dn: "CN=Test CA",
          serialNumber: "123",
          maxPathLength: null,
          keyAlgorithm: "RSA_2048",
          notBefore: undefined,
          notAfter: undefined,
          activeCaCertId: "cert-123",
          caId: "ca-123",
          crlDistributionPointUrls: [],
          disableManagedCrlDistributionPointUrl: false,
          isOcspEnabled: false,
          ocspGeneration: 0,
          crlValidityDays: 7
        },
        name: "Test CA",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        enableDirectIssuance: true,
        hasDeleteProtection: false
      };

      const mockPolicy = {
        id: "policy-123",
        name: "Test Policy for CamelCase",
        createdAt: new Date(),
        updatedAt: new Date(),
        allowWildcardCertificates: true,
        projectId: "project-123",
        description: "Test policy for camelCase validation",
        signatureAlgorithm: { defaultAlgorithm: "RSA-SHA256" },
        keyAlgorithm: { defaultKeyType: "RSA_2048" },
        attributes: [
          {
            type: CertSubjectAttributeType.COMMON_NAME,
            include: CertIncludeType.OPTIONAL,
            value: ["example.com"]
          }
        ],
        subject: undefined,
        sans: undefined,
        keyUsages: undefined,
        extendedKeyUsages: undefined,
        algorithms: undefined,
        validity: undefined
      };

      const mockCertRecord = {
        id: "cert-123",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-123",
        commonName: "test.example.com",
        friendlyName: "Test Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      };

      const camelCaseRequest = {
        commonName: "test.example.com",
        keyUsages: [
          CertKeyUsageType.DIGITAL_SIGNATURE,
          CertKeyUsageType.NON_REPUDIATION,
          CertKeyUsageType.KEY_AGREEMENT,
          CertKeyUsageType.CRL_SIGN,
          CertKeyUsageType.DECIPHER_ONLY
        ],
        extendedKeyUsages: [
          CertExtendedKeyUsageType.CLIENT_AUTH,
          CertExtendedKeyUsageType.CODE_SIGNING,
          CertExtendedKeyUsageType.OCSP_SIGNING,
          CertExtendedKeyUsageType.SERVER_AUTH
        ],
        validity: { ttl: "10d" }
      };

      const mockCertificateResultWithCa = {
        certificate: "cert",
        certificateChain: "chain",
        issuingCaCertificate: "issuing-ca",
        privateKey: "key",
        serialNumber: "123456",
        certificateId: "cert-1",
        commonName: "test.example.com",
        ca: {
          id: "ca-123",
          projectId: "project-123",
          name: "Test CA",
          status: "ACTIVE",
          createdAt: new Date(),
          updatedAt: new Date(),
          enableDirectIssuance: true,
          hasDeleteProtection: false,
          externalCa: undefined,
          internalCa: {
            id: "internal-ca-123",
            parentCaId: null,
            type: "ROOT",
            friendlyName: "Test CA",
            organization: "Test Org",
            ou: "Test OU",
            country: "US",
            province: "CA",
            locality: "SF",
            commonName: "Test CA",
            dn: "CN=Test CA",
            serialNumber: "123",
            maxPathLength: null,
            keyAlgorithm: "RSA_2048",
            notBefore: null,
            notAfter: null,
            activeCaCertId: "cert-123",
            caId: "ca-123",
            crlDistributionPointUrls: [],
            disableManagedCrlDistributionPointUrl: false,
            isOcspEnabled: false,
            ocspGeneration: 0,
            crlValidityDays: 7
          }
        }
      };

      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
      mockIssueCertFromCaResult(mockCertificateResultWithCa as any);
      vi.mocked(mockCertificateDAL.findOne).mockResolvedValue(mockCertRecord);
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockCertRecord);

      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        return callback(undefined as any);
      });

      await service.issueCertificateFromProfile({
        profileId,
        certificateRequest: camelCaseRequest,
        ...mockActorContext
      });

      // Verify that the policy validation service was called with mapped snake_case values
      expect(mockCertificatePolicyService.validateCertificateRequest).toHaveBeenCalledWith(
        "policy-123",
        expect.objectContaining({
          keyUsages: [
            CertKeyUsageType.DIGITAL_SIGNATURE,
            CertKeyUsageType.NON_REPUDIATION,
            CertKeyUsageType.KEY_AGREEMENT,
            CertKeyUsageType.CRL_SIGN,
            CertKeyUsageType.DECIPHER_ONLY
          ],
          extendedKeyUsages: [
            CertExtendedKeyUsageType.CLIENT_AUTH,
            CertExtendedKeyUsageType.CODE_SIGNING,
            CertExtendedKeyUsageType.OCSP_SIGNING,
            CertExtendedKeyUsageType.SERVER_AUTH
          ]
        }),
        expect.anything()
      );
    });

    it("should throw ForbiddenRequestError when profile is not configured for API enrollment", async () => {
      const profileId = "profile-123";
      const mockProfile = {
        id: profileId,
        projectId: "project-123",
        enrollmentType: EnrollmentType.EST, // Wrong enrollment type
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        createdAt: new Date(),
        updatedAt: new Date(),
        slug: "test-profile-est",
        description: "Test EST profile",
        estConfigId: null,
        apiConfigId: "api-config-legacy"
      };

      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);

      await expect(
        service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        })
      ).rejects.toThrow(ForbiddenRequestError);

      await expect(
        service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        })
      ).rejects.toThrow(
        "This certificate profile's enrollment method is EST, not API. Use a profile whose enrollment method is API, or request the certificate through EST."
      );
    });

    it("answers a profile in another organization like a missing one, without its enrollment type", async () => {
      const profileId = "profile-123";
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: profileId,
        projectId: "project-other",
        project: { id: "project-other", orgId: "other-org" },
        enrollmentType: EnrollmentType.EST,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        createdAt: new Date(),
        updatedAt: new Date(),
        slug: "foreign-profile"
      } as any);

      await expect(
        service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        })
      ).rejects.toThrow(
        "Certificate profile with ID 'profile-123' not found. List your organization's certificate profiles with GET /api/v1/cert-manager/certificate-profiles to find the right ID."
      );
    });

    it("lists a missing key algorithm with the other policy violations in one error", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        createdAt: new Date(),
        updatedAt: new Date(),
        slug: "test-profile",
        apiConfigId: "api-config-legacy"
      } as any);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
        id: "ca-123",
        projectId: "project-123",
        name: "Test CA",
        status: "ACTIVE",
        enableDirectIssuance: true,
        hasDeleteProtection: false,
        internalCa: { id: "internal-ca-123", type: "ROOT", keyAlgorithm: "RSA_2048", activeCaCertId: "cert-123" }
      } as any);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({
        id: "policy-123",
        projectId: "project-123",
        algorithms: { keyAlgorithm: ["RSA-2048"] }
      } as any);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: false,
        errors: ["dns_name SAN value 'forbidden.com' does not match allowed patterns: '*.example.com'"],
        warnings: []
      });

      const { keyAlgorithm: _omitted, ...requestWithoutKeyAlgorithm } = mockCertificateRequest;

      await expect(
        service.issueCertificateFromProfile({
          profileId: "profile-123",
          certificateRequest: requestWithoutKeyAlgorithm,
          ...mockActorContext
        })
      ).rejects.toThrow(
        "Certificate request does not meet the certificate policy: dns_name SAN value 'forbidden.com' does not match allowed patterns: '*.example.com'; The certificate policy restricts key algorithms, so the request must set one. Add keyAlgorithm to the request, or set a default key algorithm on the certificate profile. Allowed key algorithms: RSA_2048."
      );
    });

    it("should throw NotFoundError when profile doesn't exist", async () => {
      const profileId = "non-existent-profile";
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(undefined);

      await expect(
        service.issueCertificateFromProfile({
          profileId,
          certificateRequest: mockCertificateRequest,
          ...mockActorContext
        })
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe("signCertificateFromProfile", () => {
    const mockCSR = "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...";
    const mockValidity = { ttl: "30d" };

    const apiProfile = {
      id: "profile-123",
      projectId: "project-123",
      enrollmentType: EnrollmentType.API,
      issuerType: IssuerType.CA,
      caId: "ca-123",
      certificatePolicyId: "policy-123",
      createdAt: new Date(),
      updatedAt: new Date(),
      slug: "test-profile-sign",
      description: "Test signing profile",
      estConfigId: null,
      apiConfigId: "api-config-legacy"
    };

    const apiProfileCa = {
      id: "ca-123",
      projectId: "project-123",
      externalCa: undefined,
      internalCa: {
        id: "internal-ca-123",
        parentCaId: null,
        type: "ROOT",
        friendlyName: "Test CA",
        organization: "Test Org",
        ou: "Test OU",
        country: "US",
        province: "CA",
        locality: "SF",
        commonName: "Test CA",
        dn: "CN=Test CA",
        serialNumber: "123",
        maxPathLength: null,
        keyAlgorithm: "RSA_2048",
        notBefore: undefined,
        notAfter: undefined,
        activeCaCertId: "cert-123",
        caId: "ca-123",
        crlDistributionPointUrls: [],
        disableManagedCrlDistributionPointUrl: false,
        isOcspEnabled: false,
        ocspGeneration: 0,
        crlValidityDays: 7
      },
      name: "Test CA",
      status: "ACTIVE",
      createdAt: new Date(),
      updatedAt: new Date(),
      enableDirectIssuance: true,
      hasDeleteProtection: false
    };

    const apiProfilePolicy = {
      id: "policy-123",
      name: "Test Signing Policy",
      createdAt: new Date(),
      updatedAt: new Date(),
      allowWildcardCertificates: true,
      projectId: "project-123",
      description: "Test policy for signing certificates",
      signatureAlgorithm: { defaultAlgorithm: "RSA-SHA256" },
      keyAlgorithm: { defaultKeyType: "RSA_2048" },
      attributes: [
        {
          type: CertSubjectAttributeType.COMMON_NAME,
          include: CertIncludeType.OPTIONAL,
          value: ["example.com"]
        }
      ],
      subject: undefined,
      sans: undefined,
      keyUsages: undefined,
      extendedKeyUsages: undefined,
      algorithms: undefined,
      validity: undefined
    };

    it("should sign certificate successfully for API enrollment profile", async () => {
      const profileId = "profile-123";
      const mockSignResult = {
        certificate: "signed-cert",
        certificateChain: "chain",
        issuingCaCertificate: "issuing-ca",
        serialNumber: "789012",
        // signCertFromCa always returns the id of the certificate it persisted, and the response is
        // built from that rather than from a follow-up read.
        certificateId: "cert-456",
        commonName: "test.example.com",
        ca: {
          id: "ca-123",
          projectId: "project-123",
          name: "Test CA",
          status: "ACTIVE",
          createdAt: new Date(),
          updatedAt: new Date(),
          enableDirectIssuance: true,
          hasDeleteProtection: false,
          externalCa: undefined,
          internalCa: {
            id: "internal-ca-123",
            parentCaId: null,
            type: "ROOT",
            friendlyName: "Test CA",
            organization: "Test Org",
            ou: "Test OU",
            country: "US",
            province: "CA",
            locality: "SF",
            commonName: "Test CA",
            dn: "CN=Test CA",
            serialNumber: "123",
            maxPathLength: null,
            keyAlgorithm: "RSA_2048",
            notBefore: null,
            notAfter: null,
            activeCaCertId: "cert-123",
            caId: "ca-123",
            crlDistributionPointUrls: [],
            disableManagedCrlDistributionPointUrl: false,
            isOcspEnabled: false,
            ocspGeneration: 0,
            crlValidityDays: 7
          }
        }
      };

      const mockCertRecord = {
        id: "cert-456",
        serialNumber: "789012",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-123",
        commonName: "test.example.com",
        friendlyName: "Test Signing Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      };

      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(apiProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(apiProfileCa);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(apiProfilePolicy);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockInternalCaService.signCertFromCa).mockResolvedValue(mockSignResult as any);
      vi.mocked(mockCertificateDAL.findOne).mockResolvedValue(mockCertRecord);
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockCertRecord);
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockCertRecord);

      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        return callback(undefined as any);
      });

      const result = await service.signCertificateFromProfile({
        profileId,
        csr: mockCSR,
        validity: mockValidity,
        enrollmentType: EnrollmentType.API,
        ...mockActorContext
      });

      expect(result).toHaveProperty("certificate");
      expect(result).toHaveProperty("issuingCaCertificate");
      expect(result).toHaveProperty("certificateChain");
      expect(result).toHaveProperty("serialNumber", "789012");
      expect(result).toHaveProperty("certificateId", "cert-456");
      expect(result).not.toHaveProperty("privateKey");

      expect(mockTelemetryService.sendPostHogEvents).toHaveBeenCalledWith(
        expect.objectContaining({
          event: PostHogEventTypes.IssueCert,
          properties: expect.objectContaining({
            enrollmentType: EnrollmentType.API,
            operation: CertificateIssuanceOperation.SIGN
          })
        })
      );
    });

    it.each([
      [EnrollmentType.API, "names"],
      [EnrollmentType.SCEP, "hides"]
    ])(
      "refuses a composite CSR on a classical CA through the real key check (%s %s the CA)",
      async (enrollmentType, naming) => {
        const actual = await vi.importActual<typeof import("../certificate-common/certificate-csr-utils")>(
          "../certificate-common/certificate-csr-utils"
        );
        vi.mocked(assertCsrKeyIssuable).mockImplementationOnce(actual.assertCsrKeyIssuable);
        vi.mocked(parseCsr).mockReturnValueOnce({
          publicKey: { algorithm: { name: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512 } }
        } as any);
        vi.mocked(extractAlgorithmsFromCSR).mockReturnValueOnce({
          keyAlgorithm: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512,
          signatureAlgorithm: "RSA-SHA256" as any
        });
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
          id: "profile-123",
          projectId: "project-123",
          enrollmentType,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          slug: "test-profile-sign",
          apiConfigId: "api-config-legacy"
        } as any);
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
          id: "ca-123",
          projectId: "project-123",
          name: "Classical CA",
          status: "ACTIVE",
          internalCa: { id: "internal-ca-123", keyAlgorithm: CertKeyAlgorithm.ECDSA_P256, activeCaCertId: "cert-123" }
        } as any);
        vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({
          id: "policy-123",
          projectId: "project-123"
        } as any);
        vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
          isValid: true,
          errors: [],
          warnings: []
        });

        const result = service.signCertificateFromProfile({
          profileId: "profile-123",
          csr: mockCSR,
          validity: mockValidity,
          enrollmentType,
          ...mockActorContext
        });

        await expect(result).rejects.toBeInstanceOf(BadRequestError);
        await expect(result).rejects.toThrow("Only a composite certificate authority");
        if (naming === "names") {
          await expect(result).rejects.toThrow("certificate authority 'Classical CA'");
        } else {
          await expect(result).rejects.toThrow("this profile's certificate authority");
          await expect(result).rejects.not.toThrow("Classical CA");
        }
        expect(mockInternalCaService.signCertFromCa).not.toHaveBeenCalled();
      }
    );

    it("should throw ForbiddenRequestError when profile is not configured for API enrollment", async () => {
      const profileId = "profile-123";
      const mockProfile = {
        id: profileId,
        projectId: "project-123",
        enrollmentType: EnrollmentType.EST, // Wrong enrollment type
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        createdAt: new Date(),
        updatedAt: new Date(),
        slug: "test-profile-est-sign",
        description: "Test EST signing profile",
        estConfigId: null,
        apiConfigId: "api-config-legacy"
      };

      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);

      await expect(
        service.signCertificateFromProfile({
          profileId,
          csr: mockCSR,
          validity: mockValidity,
          enrollmentType: EnrollmentType.API,
          ...mockActorContext
        })
      ).rejects.toThrow(ForbiddenRequestError);

      await expect(
        service.signCertificateFromProfile({
          profileId,
          csr: mockCSR,
          validity: mockValidity,
          enrollmentType: EnrollmentType.API,
          ...mockActorContext
        })
      ).rejects.toThrow(
        "This certificate profile's enrollment method is EST, not API. Use a profile whose enrollment method is API, or request the certificate through EST."
      );
    });

    it("policy-checks the algorithm resolved from the profile default, not the CSR's own", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        ...apiProfile,
        defaults: { signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA512 }
      });
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(apiProfileCa);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(apiProfilePolicy);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: false,
        errors: ["Signature algorithm 'RSA-SHA512' is not allowed by the policy"],
        warnings: []
      });

      await expect(
        service.signCertificateFromProfile({
          profileId: apiProfile.id,
          csr: mockCSR,
          validity: mockValidity,
          enrollmentType: EnrollmentType.API,
          ...mockActorContext
        })
      ).rejects.toThrow(BadRequestError);

      expect(mockGetRequiredSignatureAlgorithm).toHaveBeenCalledWith({
        caId: apiProfileCa.id,
        keyAlgorithm: apiProfileCa.internalCa.keyAlgorithm
      });
      expect(mockCertificatePolicyService.validateCertificateRequest).toHaveBeenCalledWith(
        apiProfilePolicy.id,
        expect.objectContaining({ signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA512 }),
        expect.anything()
      );
      expect(mockInternalCaService.signCertFromCa).not.toHaveBeenCalled();
    });

    // Enrollment clients have no project permissions; they're checked against the profile instead.
    describe("enrollment callers", () => {
      const enrollmentProfile = (enrollmentType: EnrollmentType) =>
        ({
          id: "profile-123",
          projectId: "project-123",
          enrollmentType,
          caId: null,
          slug: "enrollment-profile",
          estConfigId: "est-config-123",
          acmeConfigId: "acme-config-123",
          scepConfigId: "scep-config-123"
        }) as unknown as Awaited<ReturnType<TCertificateProfileDALFactory["findByIdWithConfigs"]>>;

      const expectNoPermissionCheck = () => {
        expect(mockProjectPermissionService.getProjectPermission).not.toHaveBeenCalled();
        expect(mockApplicationPermissionService.getApplicationPermission).not.toHaveBeenCalled();
      };

      it.each([
        [ActorType.EST_ACCOUNT, EnrollmentType.EST],
        [ActorType.SCEP_ACCOUNT, EnrollmentType.SCEP]
      ] as const)("accepts a %s client of the profile without a permission check", async (type, enrollmentType) => {
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(enrollmentProfile(enrollmentType));

        await expect(
          service.signCertificateFromProfile({
            profileId: "profile-123",
            csr: mockCSR,
            validity: mockValidity,
            enrollmentType,
            enrollment: { type, id: "profile-123", orgId: "org-123" }
          })
        ).rejects.toThrow(
          "Certificate profile 'enrollment-profile' issues self-signed certificates, which cannot sign a CSR. Use a profile with a certificate authority."
        );

        expect(mockAcmeAccountDAL.findById).not.toHaveBeenCalled();
        expectNoPermissionCheck();
      });

      it("accepts an ACME account of the profile without a permission check", async () => {
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(
          enrollmentProfile(EnrollmentType.ACME)
        );
        vi.mocked(mockAcmeAccountDAL.findById).mockResolvedValue({ id: "account-1", profileId: "profile-123" } as any);

        await expect(
          service.signCertificateFromProfile({
            profileId: "profile-123",
            csr: mockCSR,
            validity: mockValidity,
            enrollmentType: EnrollmentType.ACME,
            enrollment: { type: ActorType.ACME_ACCOUNT, id: "account-1", orgId: "org-123" }
          })
        ).rejects.toThrow(
          "Certificate profile 'enrollment-profile' issues self-signed certificates, which cannot sign a CSR. Use a profile with a certificate authority."
        );

        expect(mockAcmeAccountDAL.findById).toHaveBeenCalledWith("account-1");
        expectNoPermissionCheck();
      });

      it("refuses an ACME account of another profile", async () => {
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(
          enrollmentProfile(EnrollmentType.ACME)
        );
        vi.mocked(mockAcmeAccountDAL.findById).mockResolvedValue({ id: "account-1", profileId: "other" } as any);

        await expect(
          service.signCertificateFromProfile({
            profileId: "profile-123",
            csr: mockCSR,
            validity: mockValidity,
            enrollmentType: EnrollmentType.ACME,
            enrollment: { type: ActorType.ACME_ACCOUNT, id: "account-1", orgId: "org-123" }
          })
        ).rejects.toThrow("ACME account is not associated with this profile");

        expectNoPermissionCheck();
      });
    });
  });

  // applyProfileDefaults keys off altNames, and a CSR-derived request carries its SANs in
  // subjectAlternativeNames instead. So the profile's default SANs land on a field this flow never
  // issues from, and keying the quota on them would charge names the certificate does not carry.
  describe("quota key SAN source on the CSR path", () => {
    const signCsrAndReadQuotaKey = async (
      defaults: object,
      csrRequest: { commonName: string; subjectAlternativeNames?: { type: string; value: string }[] },
      renewalCommonNameSanTypes?: CertSubjectAlternativeNameType[],
      enrollmentType = EnrollmentType.API
    ) => {
      const profileWithDefaultSans = {
        id: "profile-123",
        projectId: "project-123",
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        status: "active",
        enrollmentType,
        apiConfigId: "api-config-123",
        defaults
      };

      licenseService.defaultPlan = { ...licenseService.defaultPlan, maxCertificates: 5, maxWildcardCertificates: null };
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(profileWithDefaultSans as any);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
        id: "ca-123",
        projectId: "project-123",
        externalCa: undefined,
        internalCa: { id: "internal-ca-123", type: "ROOT", keyAlgorithm: "RSA_2048" }
      } as any);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({
        id: "policy-123",
        projectId: "project-123"
      } as any);
      vi.mocked(extractCertificateRequestFromCSR).mockReturnValue(csrRequest as any);

      await service
        .signCertificateFromProfile({
          profileId: "profile-123",
          csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...",
          validity: { ttl: "30d" },
          enrollmentType,
          renewalCommonNameSanTypes,
          ...mockActorContext
        })
        .catch(() => undefined);

      return mockCertManagerService.getCertificateQuotaKeyStatus.mock.calls[0][1];
    };

    it("keys on the CSR's SANs, not the profile default SANs applyProfileDefaults leaves behind", async () => {
      const probedKey = await signCsrAndReadQuotaKey(
        { subjectAltNames: [{ type: "dns_name", value: "profile-default.example.com" }] },
        { commonName: "app.example.com", subjectAlternativeNames: [{ type: "dns_name", value: "app.example.com" }] }
      );

      expect(probedKey).toBe(buildCertificateQuotaKey({ commonName: "app.example.com", altNames: "app.example.com" }));
      expect(probedKey).not.toBe(
        buildCertificateQuotaKey({
          commonName: "app.example.com",
          altNames: "profile-default.example.com,app.example.com"
        })
      );
    });

    it("builds the subject from the punycode form of the profile's default domain components", async () => {
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockInternalCaService.signCertFromCa).mockRejectedValue(new Error("stop after signing"));

      await signCsrAndReadQuotaKey({ domainComponents: ["bücher", "de"] }, { commonName: "app.example.com" });

      expect(mockCertificatePolicyService.validateCertificateRequest).toHaveBeenCalledWith(
        "policy-123",
        expect.objectContaining({ domainComponents: ["xn--bcher-kva", "de"] }),
        expect.anything()
      );
      expect(buildSubjectOverrideForCsr).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ domainComponents: ["xn--bcher-kva", "de"] })
      );
    });

    it("reports the CSR's own domain component error before converting the merged domain components", async () => {
      const csrNameError = new BadRequestError({ message: "Write the domain component as xn--citt-1na." });
      vi.mocked(extractCsrEncodedNames).mockImplementation(() => {
        throw csrNameError;
      });
      const csrRequest = { commonName: "app.example.com", domainComponents: ["cittÃ "] };
      // Only sets up the profile, CA and CSR mocks; the call itself stops at the CSR's name error.
      await signCsrAndReadQuotaKey({}, csrRequest).catch(() => undefined);

      await expect(
        service.signCertificateFromProfile({
          profileId: "profile-123",
          csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...",
          validity: { ttl: "30d" },
          enrollmentType: EnrollmentType.API,
          ...mockActorContext
        })
      ).rejects.toBe(csrNameError);
    });

    it("counts and signs the common name SAN the profile default adds to a CSR that has no SANs", async () => {
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockInternalCaService.signCertFromCa).mockRejectedValue(new Error("stop after signing"));

      const probedKey = await signCsrAndReadQuotaKey(
        { subjectAltNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: RequestReference.CommonName }] },
        { commonName: "app.example.com" }
      );

      expect(probedKey).toBe(buildCertificateQuotaKey({ commonName: "app.example.com", altNames: "app.example.com" }));
      expect(mockInternalCaService.signCertFromCa).toHaveBeenCalledWith(
        expect.objectContaining({
          altNameEntries: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "app.example.com" }]
        })
      );
    });

    it.each([
      [EnrollmentType.API, false],
      [EnrollmentType.EST, true]
    ])("asks the CA signer to hide the CA name for %s enrollment: %s", async (enrollmentType, hideCaName) => {
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockInternalCaService.signCertFromCa).mockRejectedValue(new Error("stop after signing"));

      await signCsrAndReadQuotaKey({}, { commonName: "app.example.com" }, undefined, enrollmentType);

      expect(mockInternalCaService.signCertFromCa).toHaveBeenCalledWith(expect.objectContaining({ hideCaName }));
    });

    it("limits a protocol renewal to the SAN types its certificate has, even when the profile default adds more", async () => {
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockInternalCaService.signCertFromCa).mockRejectedValue(new Error("stop after signing"));

      await signCsrAndReadQuotaKey(
        {
          subjectAltNames: [
            { type: CertSubjectAlternativeNameType.EMAIL, value: RequestReference.CommonName },
            { type: CertSubjectAlternativeNameType.UPN, value: RequestReference.CommonName }
          ]
        },
        { commonName: "user@example.com" },
        [CertSubjectAlternativeNameType.EMAIL]
      );

      expect(mockInternalCaService.signCertFromCa).toHaveBeenCalledWith(
        expect.objectContaining({
          altNameEntries: [{ type: CertSubjectAlternativeNameType.EMAIL, value: "user@example.com" }]
        })
      );
    });
  });

  describe("signCertificateFromProfile with validity dates and no TTL", () => {
    const notBefore = new Date("2027-01-01T00:00:00Z");
    const notAfter = new Date("2027-01-31T00:00:00Z");

    const signDated = (dates: { notBefore?: Date; notAfter?: Date }) =>
      service.signCertificateFromProfile({
        profileId: "profile-123",
        csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...",
        validity: { ttl: "" },
        ...dates,
        enrollmentType: EnrollmentType.API,
        ...mockActorContext
      });

    const useProfile = (defaults: Record<string, unknown> | null) =>
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        slug: "web-servers",
        enrollmentType: EnrollmentType.API,
        apiConfigId: "api-config-123",
        defaults
      } as any);

    const holdForApproval = () => {
      mockApprovalPolicyService.matchPolicy.mockResolvedValue({
        id: "approval-policy-1",
        isActive: true,
        bypassForMachineIdentities: false,
        maxRequestTtl: null
      });
      mockCertificateRequestDAL.transaction.mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
        callback({})
      );
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    beforeEach(() => {
      vi.useFakeTimers({ now: new Date("2026-12-01T00:00:00Z"), toFake: ["Date"] });
      useProfile({ ttlDays: 7 });
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
        id: "ca-123",
        projectId: "project-123",
        externalCa: undefined,
        internalCa: { id: "internal-ca-123", type: "ROOT", keyAlgorithm: "RSA_2048", activeCaCertId: "cert-123" }
      } as any);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({
        id: "policy-123",
        projectId: "project-123"
      } as any);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
    });

    it("signs and records a TTL from the dates rather than the profile default", async () => {
      const signingStopped = new Error("signing stopped by test");
      vi.mocked(mockInternalCaService.signCertFromCa).mockRejectedValue(signingStopped);

      await expect(signDated({ notBefore, notAfter })).rejects.toThrow(signingStopped);

      expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(
        expect.objectContaining({ ttl: "30d" })
      );
      const [signInput] = vi.mocked(mockInternalCaService.signCertFromCa).mock.calls[0] as any[];
      expect(signInput.ttl).toBe("30d");
    });

    it("holds a dated request with no TTL, which is worked out from the dates at approval", async () => {
      holdForApproval();

      const result = await signDated({ notBefore, notAfter });

      expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
      const [storedRequest] = mockCertificateRequestDAL.create.mock.calls[0];
      expect(storedRequest.ttl).toBeNull();
      expect(storedRequest.notAfter).toEqual(notAfter);
    });

    it("holds an undated request with the profile's default TTL", async () => {
      useProfile({ ttlDays: 30 });
      holdForApproval();

      await signDated({});

      const [storedRequest] = mockCertificateRequestDAL.create.mock.calls[0];
      expect(storedRequest.ttl).toBe("30d");
    });

    it("shows approvers the profile's default TTL for a held request with only notBefore", async () => {
      useProfile({ ttlDays: 30 });
      holdForApproval();

      await signDated({ notBefore });

      expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          requestData: expect.objectContaining({
            certificateRequest: expect.objectContaining({ validity: { ttl: "30d" } })
          })
        })
      );
    });

    it("refuses a request with no TTL source before holding it", async () => {
      useProfile(null);
      holdForApproval();

      await expect(signDated({ notBefore })).rejects.toThrow("Add notAfter, replace notBefore with ttl");
      expect(mockCertificateRequestDAL.create).not.toHaveBeenCalled();
    });
  });

  describe("signCertificateFromProfile with a subject override and additional extensions", () => {
    const templateExtension = {
      oid: "1.3.6.1.4.1.311.21.7",
      critical: false,
      value: Buffer.from([0x30, 0x03, 0x02, 0x01, 0x64])
    };

    const issuerAddedTemplateExtension = {
      oid: templateExtension.oid,
      critical: false,
      value: templateExtension.value.toString("base64"),
      issuerAdded: true
    };

    const signWithOverride = (enrollmentType = EnrollmentType.MICROSOFT_AUTOENROLLMENT) =>
      service.signCertificateFromProfile({
        profileId: "profile-123",
        csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...",
        validity: { ttl: "30d" },
        enrollmentType,
        issuerNameOverride: {
          commonName: "laptop01.corp.example.com",
          altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "laptop01.corp.example.com" }]
        },
        additionalExtensions: [templateExtension],
        ...mockActorContext
      });

    beforeEach(() => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        slug: "web-servers",
        enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
        apiConfigId: "api-config-123"
      } as any);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
        id: "ca-123",
        projectId: "project-123",
        externalCa: undefined,
        internalCa: { id: "internal-ca-123", type: "ROOT", keyAlgorithm: "RSA_2048", activeCaCertId: "cert-123" }
      } as any);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({
        id: "policy-123",
        projectId: "project-123"
      } as any);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: [],
        resolvedCustomExtensions: [issuerAddedTemplateExtension]
      });
      vi.mocked(extractCertificateRequestFromCSR).mockReturnValue({
        commonName: "dc01.corp.example.com",
        subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "dc01.corp.example.com" }],
        customExtensions: [{ oid: templateExtension.oid, critical: false, value: "MAA=" }]
      } as any);
    });

    it("validates and signs the override's names, not the CSR's, and carries the additional extension", async () => {
      await signWithOverride().catch(() => undefined);

      const [, validatedRequest, validationOptions] = vi.mocked(mockCertificatePolicyService.validateCertificateRequest)
        .mock.calls[0];
      expect(validationOptions?.issuerAddedExtensions).toEqual([issuerAddedTemplateExtension]);
      expect(validationOptions?.encodedNames).toBeUndefined();
      expect(extractCsrEncodedNames).not.toHaveBeenCalled();
      expect(validatedRequest.commonName).toBe("laptop01.corp.example.com");
      expect(validatedRequest.subjectAlternativeNames).toEqual([
        { type: CertSubjectAlternativeNameType.DNS_NAME, value: "laptop01.corp.example.com" }
      ]);
      expect(validatedRequest.customExtensions ?? []).not.toContainEqual(
        expect.objectContaining({ oid: templateExtension.oid })
      );

      const [signInput] = vi.mocked(mockInternalCaService.signCertFromCa).mock.calls[0] as any[];
      expect(signInput.subjectOverride.toString()).toBe("CN=laptop01.corp.example.com");
      expect(signInput.altNames).toBeUndefined();
      expect(signInput.altNameEntries).toEqual([
        { type: CertSubjectAlternativeNameType.DNS_NAME, value: "laptop01.corp.example.com" }
      ]);
      expect(signInput.customExtensions).toEqual([issuerAddedTemplateExtension]);
    });

    it("refuses the request when policy validation rejects an extension the issuer adds", async () => {
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: false,
        errors: ["Custom extension '1.3.6.1.4.1.311.25.2' value 'S-1-5-21-1-2-3-1105' is denied by this policy."],
        warnings: []
      });

      await expect(signWithOverride()).rejects.toThrow(/is denied by this policy/);
      expect(mockInternalCaService.signCertFromCa).not.toHaveBeenCalled();
    });

    it("refuses replacement names from an enrollment method that does not keep them through approval", async () => {
      await expect(signWithOverride(EnrollmentType.API)).rejects.toThrow(
        "API enrollment cannot replace the names in the certificate request."
      );
      expect(mockCertificatePolicyService.validateCertificateRequest).not.toHaveBeenCalled();
      expect(mockInternalCaService.signCertFromCa).not.toHaveBeenCalled();
    });

    it("links a Microsoft Autoenrollment renewal to the certificate it replaces", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        slug: "web-servers",
        enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
        apiConfigId: "api-config-123"
      } as any);
      mockCertificateRequestService.createCertificateRequest.mockResolvedValue({
        id: "sign-req-1",
        createdAt: new Date()
      });
      vi.mocked(mockInternalCaService.signCertFromCa).mockImplementation((async (dto: any) => {
        await dto.onPersisted?.({ id: "cert-new", notAfter: new Date(Date.now() + 86400000) }, {});
        return {
          certificate: "cert",
          certificateChain: "chain",
          issuingCaCertificate: "ca",
          certificateId: "cert-new"
        };
      }) as any);

      await service
        .signCertificateFromProfile({
          profileId: "profile-123",
          csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...",
          validity: { ttl: "30d" },
          enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
          issuanceOperation: CertificateIssuanceOperation.RENEW,
          originalCertificateId: "cert-old",
          ...mockActorContext
        })
        .catch(() => undefined);

      expect(mockInternalCaService.signCertFromCa).toHaveBeenCalled();

      expect(mockCertificateDAL.updateById).toHaveBeenCalledWith(
        "cert-new",
        expect.objectContaining({ renewedFromCertificateId: "cert-old" }),
        expect.anything()
      );
      const linkWrites = vi
        .mocked(mockCertificateDAL.updateById)
        .mock.calls.filter(([certificateId, data]) => certificateId === "cert-old" && "renewedByCertificateId" in data);
      expect(linkWrites).toEqual([["cert-old", { renewedByCertificateId: "cert-new" }, expect.anything()]]);
      expect(mockCertificateDAL.findByIdForUpdate).toHaveBeenCalledWith("cert-old", expect.anything());
    });

    it("links an EST re-enrollment to the certificate it replaces, once", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        slug: "web-servers",
        enrollmentType: EnrollmentType.EST,
        apiConfigId: "api-config-123"
      } as any);
      mockCertificateRequestService.createCertificateRequest.mockResolvedValue({
        id: "sign-req-1",
        createdAt: new Date()
      });
      vi.mocked(mockInternalCaService.signCertFromCa).mockImplementation((async (dto: any) => {
        await dto.onPersisted?.({ id: "cert-new", notAfter: new Date(Date.now() + 86400000) }, {});
        return {
          certificate: "cert",
          certificateChain: "chain",
          issuingCaCertificate: "ca",
          certificateId: "cert-new"
        };
      }) as any);

      await service
        .signCertificateFromProfile({
          profileId: "profile-123",
          csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...",
          validity: { ttl: "30d" },
          enrollmentType: EnrollmentType.EST,
          issuanceOperation: CertificateIssuanceOperation.RENEW,
          originalCertificateId: "cert-old",
          ...mockActorContext
        })
        .catch(() => undefined);

      expect(mockInternalCaService.signCertFromCa).toHaveBeenCalled();

      const linkWrites = vi
        .mocked(mockCertificateDAL.updateById)
        .mock.calls.filter(([certificateId, data]) => certificateId === "cert-old" && "renewedByCertificateId" in data);
      expect(linkWrites).toEqual([["cert-old", { renewedByCertificateId: "cert-new" }, expect.anything()]]);
    });

    it("doesn't link an EST re-enrollment to a certificate revoked while it was being signed", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        slug: "web-servers",
        enrollmentType: EnrollmentType.EST,
        apiConfigId: "api-config-123"
      } as any);
      mockCertificateRequestService.createCertificateRequest.mockResolvedValue({
        id: "sign-req-1",
        createdAt: new Date()
      });
      vi.mocked(mockCertificateDAL.findByIdForUpdate).mockResolvedValue({
        id: "cert-old",
        commonName: "device.example.com",
        serialNumber: "01",
        deletedAt: null,
        status: CertStatus.REVOKED,
        revokedAt: new Date("2026-11-28T09:15:00.000Z")
      } as any);
      vi.mocked(mockInternalCaService.signCertFromCa).mockImplementation((async (dto: any) => {
        await dto.onPersisted?.({ id: "cert-new", notAfter: new Date(Date.now() + 86400000) }, {});
        return {
          certificate: "cert",
          certificateChain: "chain",
          issuingCaCertificate: "ca",
          certificateId: "cert-new"
        };
      }) as any);

      await expect(
        service.signCertificateFromProfile({
          profileId: "profile-123",
          csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...",
          validity: { ttl: "30d" },
          enrollmentType: EnrollmentType.EST,
          issuanceOperation: CertificateIssuanceOperation.RENEW,
          originalCertificateId: "cert-old",
          ...mockActorContext
        })
      ).rejects.toThrow(
        "Certificate 'device.example.com' was revoked on 2026-11-28T09:15:00.000Z. It can no longer be renewed."
      );

      expect(mockCertificateDAL.updateById).not.toHaveBeenCalledWith("cert-old", expect.anything(), expect.anything());
    });

    it("records the request number hook inside the issuance transaction", async () => {
      const issuanceTx = { isTransaction: true };
      const onCertificateRequestPersisted = vi.fn().mockResolvedValue(undefined);
      const signRequestCreatedAt = new Date("2026-11-14T10:00:00.123Z");
      mockCertificateRequestService.createCertificateRequest.mockResolvedValue({
        id: "sign-req-1",
        createdAt: signRequestCreatedAt
      });
      vi.mocked(mockInternalCaService.signCertFromCa).mockImplementation((async (dto: any) => {
        await dto.onPersisted?.({ id: "cert-new", notAfter: new Date(Date.now() + 86400000) }, issuanceTx);
        return {
          certificate: "cert",
          certificateChain: "chain",
          issuingCaCertificate: "ca",
          certificateId: "cert-new"
        };
      }) as any);

      await service
        .signCertificateFromProfile({
          profileId: "profile-123",
          csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...",
          validity: { ttl: "30d" },
          enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
          onCertificateRequestPersisted,
          ...mockActorContext
        })
        .catch(() => undefined);

      expect(onCertificateRequestPersisted).toHaveBeenCalledWith(
        expect.objectContaining({ id: "sign-req-1", createdAt: signRequestCreatedAt }),
        issuanceTx
      );
    });

    describe("a renewal held for approval", () => {
      const holdTx = { isTransaction: true };

      const signHeldRenewal = (enrollmentType: EnrollmentType, onCertificateRequestPersisted = vi.fn()) =>
        service.signCertificateFromProfile({
          profileId: "profile-123",
          csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...",
          validity: { ttl: "30d" },
          enrollmentType,
          issuanceOperation: CertificateIssuanceOperation.RENEW,
          originalCertificateId: "cert-old",
          onCertificateRequestPersisted,
          ...mockActorContext
        });

      beforeEach(() => {
        mockApprovalPolicyService.matchPolicy.mockResolvedValue({
          id: "approval-policy-1",
          isActive: true,
          bypassForMachineIdentities: false,
          maxRequestTtl: null
        });
        mockCertificateRequestDAL.transaction.mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
          callback(holdTx)
        );
      });

      it("stores the certificate a Microsoft Autoenrollment renewal replaces on the held request", async () => {
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
          id: "profile-123",
          projectId: "project-123",
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          slug: "web-servers",
          enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
          apiConfigId: "api-config-123"
        } as any);

        const result = await signHeldRenewal(EnrollmentType.MICROSOFT_AUTOENROLLMENT);

        expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
        const [storedRequest] = mockCertificateRequestDAL.create.mock.calls[0];
        expect(storedRequest.renewedFromCertificateId).toBe("cert-old");
      });

      it("does not store a renewal link for a method that leaves renewals unlinked", async () => {
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
          id: "profile-123",
          projectId: "project-123",
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          slug: "web-servers",
          enrollmentType: EnrollmentType.EST,
          apiConfigId: "api-config-123"
        } as any);

        const result = await signHeldRenewal(EnrollmentType.EST);

        expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
        const [storedRequest] = mockCertificateRequestDAL.create.mock.calls[0];
        expect(storedRequest.renewedFromCertificateId).toBeNull();
      });

      it("runs the request number hook in the transaction that holds the request", async () => {
        const onCertificateRequestPersisted = vi.fn().mockResolvedValue(undefined);
        const heldRequestCreatedAt = new Date("2026-11-14T10:00:00.123Z");
        mockCertificateRequestDAL.create.mockResolvedValue({ id: "cert-req-123", createdAt: heldRequestCreatedAt });

        await signHeldRenewal(EnrollmentType.MICROSOFT_AUTOENROLLMENT, onCertificateRequestPersisted);

        expect(onCertificateRequestPersisted).toHaveBeenCalledWith(
          expect.objectContaining({ id: "cert-req-123", createdAt: heldRequestCreatedAt }),
          holdTx
        );
      });
    });

    it("keeps the additional extension on a request held for approval", async () => {
      mockApprovalPolicyService.matchPolicy.mockResolvedValue({
        id: "approval-policy-1",
        isActive: true,
        bypassForMachineIdentities: false,
        maxRequestTtl: null
      });
      mockCertificateRequestDAL.transaction.mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
        callback({})
      );

      const result = await signWithOverride();

      expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
      expect(mockInternalCaService.signCertFromCa).not.toHaveBeenCalled();
      const [storedRequest] = mockCertificateRequestDAL.create.mock.calls[0];
      expect(storedRequest.commonName).toBe("laptop01.corp.example.com");
      expect(JSON.parse(storedRequest.customExtensions ?? "[]")).toContainEqual(
        expect.objectContaining({ oid: templateExtension.oid })
      );
    });
  });

  describe("an EST re-enrollment held for approval", () => {
    it("records the name of the certificate it replaces, for the approval's audit events", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        slug: "devices",
        enrollmentType: EnrollmentType.EST,
        estConfigId: "est-config-123"
      } as any);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
        id: "ca-123",
        projectId: "project-123",
        externalCa: undefined,
        internalCa: { id: "internal-ca-123", type: "ROOT", keyAlgorithm: "RSA_2048" }
      } as any);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({
        id: "policy-123",
        projectId: "project-123"
      } as any);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      } as any);
      vi.mocked(extractCertificateRequestFromCSR).mockReturnValue({ commonName: "device-renamed.example.com" } as any);
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue({
        id: "cert-old",
        commonName: "device.example.com",
        altNames: "device.example.com"
      } as any);
      vi.mocked(mockCertificateDAL.hasRenewalAwaitingApproval).mockResolvedValue(false);
      vi.mocked(mockCertificateRequestDAL.transaction).mockImplementation((async (
        callback: (tx: any) => Promise<unknown>
      ) => callback({})) as never);
      mockApprovalPolicyService.matchPolicy.mockResolvedValue({ id: "approval-policy-1", isActive: true } as any);

      await service
        .signCertificateFromProfile({
          profileId: "profile-123",
          csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...",
          validity: { ttl: "30d" },
          enrollmentType: EnrollmentType.EST,
          issuanceOperation: CertificateIssuanceOperation.RENEW,
          originalCertificateId: "cert-old",
          ...mockActorContext
        })
        .catch(() => undefined);

      expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          requestData: expect.objectContaining({
            renewalOfCertificateId: "cert-old",
            renewalOfCertificateName: "device.example.com"
          })
        })
      );
    });
  });

  describe("orderCertificate", () => {
    const mockCertificateOrder = {
      altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "example.com" }],
      validity: { ttl: "30d" },
      commonName: "example.com",
      keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE],
      extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
      signatureAlgorithm: "RSA-SHA256",
      keyAlgorithm: "RSA_2048"
    };

    it("should throw ForbiddenRequestError when profile is not configured for API enrollment", async () => {
      const profileId = "profile-123";
      const mockProfile = {
        id: profileId,
        projectId: "project-123",
        enrollmentType: EnrollmentType.EST, // Wrong enrollment type
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        createdAt: new Date(),
        updatedAt: new Date(),
        slug: "test-profile-est-order",
        description: "Test EST order profile",
        estConfigId: null,
        apiConfigId: "api-config-legacy"
      };

      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);

      await expect(
        service.orderCertificate({
          profileId,
          certificateOrder: mockCertificateOrder,
          ...mockActorContext
        })
      ).rejects.toThrow(ForbiddenRequestError);

      await expect(
        service.orderCertificate({
          profileId,
          certificateOrder: mockCertificateOrder,
          ...mockActorContext
        })
      ).rejects.toThrow(
        "This certificate profile's enrollment method is EST, not API. Use a profile whose enrollment method is API, or request the certificate through EST."
      );
    });

    describe("common name default SAN on an order with a CSR", () => {
      const queuedAltNames = async (externalCaType: CaType) => {
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
          id: "profile-csr-order",
          projectId: "project-123",
          enrollmentType: EnrollmentType.API,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          slug: "csr-order-profile",
          apiConfigId: "api-config-1",
          defaults: {
            subjectAltNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: RequestReference.CommonName }]
          }
        } as any);
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
          id: "ca-123",
          projectId: "project-123",
          status: CaStatus.ACTIVE,
          externalCa: { id: "ext-ca-1", type: externalCaType }
        } as any);
        vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
          isValid: true,
          errors: []
        } as any);
        vi.mocked(mockCertificateRequestDAL.transaction).mockImplementation((async (
          callback: (tx: any) => Promise<unknown>
        ) => callback({})) as never);
        vi.mocked(mockApprovalPolicyDAL.findByProjectId).mockResolvedValue([]);

        await service
          .orderCertificate({
            profileId: "profile-csr-order",
            certificateOrder: {
              ...mockCertificateOrder,
              commonName: "test.example.com",
              altNames: [],
              csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC..."
            },
            ...mockActorContext
          })
          .catch(() => undefined);

        const [queued] = vi.mocked(mockCertificateIssuanceQueue.queueCertificateIssuance).mock.calls[0] ?? [];
        return (queued as { altNames?: unknown } | undefined)?.altNames;
      };

      it("adds the common name SAN for a CA that issues from our SAN list", async () => {
        expect(await queuedAltNames(CaType.DIGICERT)).toEqual([
          { type: CertSubjectAlternativeNameType.DNS_NAME, value: "test.example.com" }
        ]);
      });

      it("adds nothing for a CA that signs the CSR as sent", async () => {
        expect(await queuedAltNames(CaType.ADCS)).toEqual([]);
      });
    });

    describe("validity dates on an external CA order", () => {
      const orderOnExternalCa = async (
        defaults: Record<string, unknown>,
        dates: { notBefore?: Date; notAfter?: Date }
      ) => {
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
          id: "profile-pca-order",
          projectId: "project-123",
          enrollmentType: EnrollmentType.API,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          slug: "pca-order-profile",
          apiConfigId: "api-config-1",
          defaults
        } as any);
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
          id: "ca-123",
          projectId: "project-123",
          status: CaStatus.ACTIVE,
          externalCa: { id: "ext-ca-1", type: CaType.AWS_PCA }
        } as any);
        vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
          isValid: true,
          errors: []
        } as any);
        mockApprovalPolicyService.matchPolicy.mockResolvedValue({
          id: "approval-policy-1",
          isActive: true,
          bypassForMachineIdentities: false,
          maxRequestTtl: null
        });

        return service.orderCertificate({
          profileId: "profile-pca-order",
          certificateOrder: {
            ...mockCertificateOrder,
            validity: { ttl: "" },
            ...dates,
            csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC..."
          } as any,
          ...mockActorContext
        });
      };
      const inAYear = () => new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

      it("refuses notAfter alone before anything is queued or held", async () => {
        await expect(orderOnExternalCa({}, { notAfter: inAYear() })).rejects.toThrow(
          "This profile's certificate authority sets the validity dates itself, so it doesn't accept notBefore or notAfter. Remove them and pass ttl."
        );
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
        expect(mockCertificateRequestDAL.create).not.toHaveBeenCalled();
      });

      it("refuses dates even when the profile has a default TTL the CA would use instead", async () => {
        await expect(orderOnExternalCa({ ttlDays: 30 }, { notBefore: new Date() })).rejects.toThrow(
          "sets the validity dates itself, so it doesn't accept notBefore or notAfter. Remove them and pass ttl, or leave ttl out to use the profile's default TTL."
        );
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
        expect(mockCertificateRequestDAL.create).not.toHaveBeenCalled();
      });

      it("asks for a TTL, not notAfter, when the order has no validity at all", async () => {
        await expect(orderOnExternalCa({}, {})).rejects.toThrow(
          "Certificate issuance requires a validity period. Pass ttl, or set a default TTL on the certificate profile."
        );
      });
    });

    it("refuses a GoDaddy order whose default SAN GoDaddy cannot issue before holding it for approval", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-godaddy",
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        slug: "godaddy-profile",
        apiConfigId: "api-config-1",
        defaults: {
          subjectAltNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "other.example.com" }]
        }
      } as any);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
        id: "ca-123",
        projectId: "project-123",
        status: CaStatus.ACTIVE,
        externalCa: { id: "ext-ca-1", type: CaType.GODADDY }
      } as any);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: []
      } as any);
      mockApprovalPolicyService.matchPolicy.mockResolvedValue({ id: "approval-policy-1", isActive: true } as any);

      await expect(
        service.orderCertificate({
          profileId: "profile-godaddy",
          certificateOrder: {
            ...mockCertificateOrder,
            commonName: "app.example.com",
            altNames: []
          },
          ...mockActorContext
        })
      ).rejects.toThrow('additional domain "other.example.com" is not supported');
      expect(mockCertificateRequestDAL.transaction).not.toHaveBeenCalled();
    });

    describe("CA certificate orders", () => {
      const profileId = "profile-ca-order";
      const caOrder = {
        ...mockCertificateOrder,
        basicConstraints: { isCA: true, pathLength: 1 }
      };

      const mockProfile = {
        id: profileId,
        projectId: "project-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        createdAt: new Date(),
        updatedAt: new Date(),
        slug: "aws-pca-profile",
        description: "AWS PCA profile",
        estConfigId: null,
        apiConfigId: "api-config-1"
      };

      const setupCa = (externalCaType: CaType | null) => {
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile as any);
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
          id: "ca-123",
          projectId: "project-123",
          status: CaStatus.ACTIVE,
          externalCa: externalCaType ? { id: "ext-ca-1", type: externalCaType } : null
        } as any);
        vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
          isValid: true,
          errors: []
        } as any);
        vi.mocked(mockCertificateRequestDAL.transaction).mockImplementation((async (
          callback: (tx: any) => Promise<unknown>
        ) => callback({})) as never);
      };

      it("rejects CA issuance for an external CA other than AWS Private CA", async () => {
        setupCa(CaType.DIGICERT);

        await expect(
          service.orderCertificate({ profileId, certificateOrder: caOrder, ...mockActorContext })
        ).rejects.toThrow("CA certificate issuance is not supported for this external certificate authority");
      });

      it("persists the CSR subject on the request row when an approval policy applies", async () => {
        const source = readFileSync(join(__dirname, "certificate-v3-service.ts"), "utf8");
        const approvalWrite = source.slice(source.indexOf("CertificateRequestStatus.PENDING_APPROVAL") - 2500);

        for (const field of ["organization", "organizationalUnit", "country", "state", "locality"]) {
          expect(approvalWrite, `the CSR approval branch must persist ${field}`).toContain(
            `${field}: mappedCertificateRequest.${field}`
          );
        }
      });

      it("passes basicConstraints to the issuance queue for AWS Private CA", async () => {
        setupCa(CaType.AWS_PCA);
        vi.mocked(mockApprovalPolicyDAL.findByProjectId).mockResolvedValue([]);

        await service.orderCertificate({ profileId, certificateOrder: caOrder, ...mockActorContext });

        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).toHaveBeenCalledWith(
          expect.objectContaining({ basicConstraints: { isCA: true, pathLength: 1 } })
        );
        expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(
          expect.objectContaining({ basicConstraints: { isCA: true, pathLength: 1 } })
        );
      });

      it("refuses a queued order at the pending request cap before writing the request", async () => {
        setupCa(CaType.AWS_PCA);
        vi.mocked(mockApprovalPolicyDAL.findByProjectId).mockResolvedValue([]);
        licenseService.defaultPlan = { ...licenseService.defaultPlan, pkiPendingCertificateRequestsPerOrgLimit: 1 };
        vi.mocked(mockCertificateRequestDAL.countPendingInOrgTree).mockResolvedValueOnce(1);
        config.isCloud = true;
        try {
          await expect(
            service.orderCertificate({ profileId, certificateOrder: caOrder, ...mockActorContext })
          ).rejects.toMatchObject({ name: "ResourceLimitExceeded" });
        } finally {
          config.isCloud = false;
        }

        expect(mockCertificateRequestService.createCertificateRequest).not.toHaveBeenCalled();
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
      });

      // The approval branch writes its own request row, and issuance later reads it back.
      it("persists basicConstraints on the request row when an approval policy applies", async () => {
        setupCa(CaType.AWS_PCA);
        vi.mocked(mockApprovalPolicyService.matchPolicy).mockResolvedValue({
          id: "approval-policy-1",
          isActive: true,
          scopeType: null,
          scopeId: null,
          bypassForMachineIdentities: false,
          maxRequestTtl: null,
          conditions: { conditions: [{ profileNames: [mockProfile.slug] }] }
        } as any);

        await service.orderCertificate({ profileId, certificateOrder: caOrder, ...mockActorContext });

        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
        // The value matters, the storage form does not.
        const [persistedRow] = vi.mocked(mockCertificateRequestDAL.create).mock.calls[0] as [
          { basicConstraints?: unknown }
        ];
        const persisted =
          typeof persistedRow.basicConstraints === "string"
            ? (JSON.parse(persistedRow.basicConstraints) as unknown)
            : persistedRow.basicConstraints;
        expect(persisted).toEqual({ isCA: true, pathLength: 1 });
        expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
          expect.objectContaining({
            requestData: expect.objectContaining({
              certificateRequest: expect.objectContaining({ basicConstraints: { isCA: true, pathLength: 1 } })
            })
          })
        );
      });

      it("notifies approvers only after the held order commits", async () => {
        setupCa(CaType.AWS_PCA);
        vi.mocked(mockApprovalPolicyService.matchPolicy).mockResolvedValue({
          id: "approval-policy-1",
          isActive: true,
          scopeType: null,
          scopeId: null,
          bypassForMachineIdentities: false,
          maxRequestTtl: null,
          conditions: { conditions: [{ profileNames: [mockProfile.slug] }] }
        } as any);
        const events: string[] = [];
        mockApprovalPolicyService.createRequestFromPolicy.mockResolvedValue({
          request: { id: "approval-req-123", steps: [] },
          notifyApprovers: vi.fn(async () => {
            events.push("notify");
          })
        } as never);
        const runTransaction = vi.mocked(mockCertificateRequestDAL.transaction).getMockImplementation()! as unknown as (
          callback: never
        ) => Promise<unknown>;
        vi.mocked(mockCertificateRequestDAL.transaction).mockImplementation((async (callback: never) => {
          const result: unknown = await runTransaction(callback);
          events.push("commit");
          return result;
        }) as never);

        await service.orderCertificate({ profileId, certificateOrder: caOrder, ...mockActorContext });

        expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
          expect.objectContaining({ deferApproverNotification: true })
        );
        expect(events).toEqual(["commit", "notify"]);
      });

      it("rejects a CA order for AWS Private CA without a path length", async () => {
        setupCa(CaType.AWS_PCA);

        await expect(
          service.orderCertificate({
            profileId,
            certificateOrder: { ...mockCertificateOrder, basicConstraints: { isCA: true } },
            ...mockActorContext
          })
        ).rejects.toThrow("path length between 0 and 3 is required");
      });

      it("rejects an order for Google Cloud CA Service with a UPN name before anything is queued", async () => {
        setupCa(CaType.GCP_CAS);

        await expect(
          service.orderCertificate({
            profileId,
            certificateOrder: {
              ...mockCertificateOrder,
              altNames: [{ type: CertSubjectAlternativeNameType.UPN, value: "alice@corp.example" }]
            },
            ...mockActorContext
          })
        ).rejects.toThrow("can't request a UPN subject alternative name from Google Cloud CA Service");
        expect(mockCertificateRequestService.createCertificateRequest).not.toHaveBeenCalled();
      });
    });

    describe("external CA order TTL", () => {
      const profileId = "profile-no-ttl";

      const orderFromExternalCa = (
        externalCaType: CaType,
        { requestTtl = "", profileDefaultTtlDays }: { requestTtl?: string; profileDefaultTtlDays?: number } = {}
      ) => {
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
          id: profileId,
          projectId: "project-123",
          enrollmentType: EnrollmentType.API,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          slug: "no-ttl-profile",
          apiConfigId: "api-config-1",
          defaults: profileDefaultTtlDays ? { ttlDays: profileDefaultTtlDays } : null
        } as any);
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
          id: "ca-123",
          projectId: "project-123",
          status: CaStatus.ACTIVE,
          externalCa: { id: "ext-ca-1", type: externalCaType }
        } as any);
        vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
          isValid: true,
          errors: []
        } as any);
        vi.mocked(mockCertificateRequestDAL.transaction).mockImplementation((async (
          callback: (tx: any) => Promise<unknown>
        ) => callback({})) as never);

        return service.orderCertificate({
          profileId,
          certificateOrder: { ...mockCertificateOrder, validity: { ttl: requestTtl } },
          ...mockActorContext
        });
      };

      it.each([CaType.ADCS, CaType.AZURE_AD_CS])(
        "accepts a %s order and leaves validity to the certificate template",
        async (caType) => {
          await orderFromExternalCa(caType);

          expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(
            expect.objectContaining({ ttl: undefined })
          );
          expect(mockCertificateIssuanceQueue.queueCertificateIssuance).toHaveBeenCalledWith(
            expect.objectContaining({ ttl: undefined })
          );
        }
      );

      it("stores no TTL on the held request row of an ADCS order under an approval policy", async () => {
        vi.mocked(mockApprovalPolicyService.matchPolicy).mockResolvedValue({
          id: "approval-policy-1",
          isActive: true
        } as any);

        await orderFromExternalCa(CaType.ADCS);

        expect(mockCertificateRequestDAL.create).toHaveBeenCalledWith(
          expect.objectContaining({ ttl: null }),
          expect.anything()
        );
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
      });

      it.each([
        { name: "the request TTL", input: { requestTtl: "30d", profileDefaultTtlDays: 10 }, ttl: "30d" },
        { name: "the profile default TTL", input: { profileDefaultTtlDays: 10 }, ttl: "10d" }
      ])("uses $name for an ADCS order when one is set", async ({ input, ttl }) => {
        await orderFromExternalCa(CaType.ADCS, input);

        expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(
          expect.objectContaining({ ttl })
        );
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).toHaveBeenCalledWith(
          expect.objectContaining({ ttl })
        );
      });

      it.each([CaType.DIGICERT, CaType.AWS_PCA])("still refuses a %s order", async (caType) => {
        await expect(orderFromExternalCa(caType)).rejects.toThrow(
          "Certificate issuance requires a validity period. Pass ttl, or set a default TTL on the certificate profile."
        );
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
      });
    });
  });

  describe("algorithm compatibility (integration tests)", () => {
    const mockProfile = {
      id: "profile-1",
      slug: "test-profile",
      projectId: "project-1",
      caId: "ca-1",
      certificatePolicyId: "policy-1",
      enrollmentType: EnrollmentType.API,
      issuerType: IssuerType.CA,
      createdAt: new Date(),
      updatedAt: new Date(),
      description: "Test profile for algorithm compatibility",
      estConfigId: null,
      apiConfigId: "api-config-legacy"
    };

    const mockCertificateRequest = {
      commonName: "test.example.com",
      validity: { ttl: "30d" },
      keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE],
      extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH]
    };

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("should successfully process RSA algorithms with RSA CAs", async () => {
      const rsaCa = {
        id: "ca-1",
        projectId: "project-1",
        status: "active",
        name: "RSA Test CA",
        createdAt: new Date(),
        updatedAt: new Date(),
        enableDirectIssuance: true,
        hasDeleteProtection: false,
        externalCa: undefined,
        internalCa: {
          id: "internal-ca-1",
          parentCaId: null,
          type: "ROOT",
          friendlyName: "RSA Test CA",
          organization: "Test Org",
          ou: "Test OU",
          country: "US",
          province: "CA",
          locality: "SF",
          commonName: "RSA Test CA",
          dn: "CN=RSA Test CA",
          serialNumber: "123",
          maxPathLength: null,
          keyAlgorithm: "RSA_2048",
          notBefore: undefined,
          notAfter: undefined,
          activeCaCertId: "cert-123",
          caId: "ca-1",
          crlDistributionPointUrls: [],
          disableManagedCrlDistributionPointUrl: false,
          isOcspEnabled: false,
          ocspGeneration: 0,
          crlValidityDays: 7
        }
      };

      const rsaPolicy = {
        id: "policy-1",
        name: "RSA Policy",
        createdAt: new Date(),
        updatedAt: new Date(),
        allowWildcardCertificates: true,
        projectId: "project-1",
        description: "RSA policy for algorithm compatibility",
        signatureAlgorithm: {
          allowedAlgorithms: ["SHA256-RSA", "SHA384-RSA"]
        },
        keyAlgorithm: null,
        attributes: [
          {
            type: CertSubjectAttributeType.COMMON_NAME,
            include: CertIncludeType.OPTIONAL,
            value: ["example.com"]
          }
        ],
        subject: undefined,
        sans: undefined,
        keyUsages: undefined,
        extendedKeyUsages: undefined,
        algorithms: undefined,
        validity: undefined
      };

      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(rsaCa);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(rsaPolicy);
      mockIssueCertFromCaResult({
        certificate: "cert",
        certificateChain: "chain",
        issuingCaCertificate: "ca-cert",
        privateKey: "key",
        serialNumber: "123456",
        certificateId: "cert-1",
        commonName: "test.example.com",
        ca: rsaCa as any
      });
      vi.mocked(mockCertificateDAL.findOne).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        return callback(undefined as any);
      });

      // Should not throw - RSA CA is compatible with RSA signature algorithms
      await expect(
        service.issueCertificateFromProfile({
          profileId: mockProfile.id,
          certificateRequest: {
            ...mockCertificateRequest,
            signatureAlgorithm: "RSA-SHA256"
          },
          ...mockActorContext
        })
      ).resolves.toBeDefined();
    });

    it("should successfully process ECDSA algorithms with EC CAs", async () => {
      const ecCa = {
        id: "ca-1",
        projectId: "project-1",
        status: "active",
        name: "EC Test CA",
        createdAt: new Date(),
        updatedAt: new Date(),
        enableDirectIssuance: true,
        hasDeleteProtection: false,
        externalCa: undefined,
        internalCa: {
          id: "internal-ca-1",
          parentCaId: null,
          type: "ROOT",
          friendlyName: "EC Test CA",
          organization: "Test Org",
          ou: "Test OU",
          country: "US",
          province: "CA",
          locality: "SF",
          commonName: "EC Test CA",
          dn: "CN=EC Test CA",
          serialNumber: "123",
          maxPathLength: null,
          keyAlgorithm: "EC_prime256v1",
          notBefore: undefined,
          notAfter: undefined,
          activeCaCertId: "cert-123",
          caId: "ca-1",
          crlDistributionPointUrls: [],
          disableManagedCrlDistributionPointUrl: false,
          isOcspEnabled: false,
          ocspGeneration: 0,
          crlValidityDays: 7
        }
      };

      const ecdsaPolicy = {
        id: "policy-1",
        name: "ECDSA Policy",
        createdAt: new Date(),
        updatedAt: new Date(),
        allowWildcardCertificates: true,
        projectId: "project-1",
        description: "ECDSA policy for algorithm compatibility",
        signatureAlgorithm: {
          allowedAlgorithms: ["SHA256-ECDSA", "SHA384-ECDSA"]
        },
        keyAlgorithm: null,
        attributes: [
          {
            type: CertSubjectAttributeType.COMMON_NAME,
            include: CertIncludeType.OPTIONAL,
            value: ["example.com"]
          }
        ],
        subject: undefined,
        sans: undefined,
        keyUsages: undefined,
        extendedKeyUsages: undefined,
        algorithms: undefined,
        validity: undefined
      };

      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(ecCa);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(ecdsaPolicy);
      mockIssueCertFromCaResult({
        certificate: "cert",
        certificateChain: "chain",
        issuingCaCertificate: "ca-cert",
        privateKey: "key",
        serialNumber: "123456",
        certificateId: "cert-1",
        commonName: "test.example.com",
        ca: ecCa as any
      });
      vi.mocked(mockCertificateDAL.findOne).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        return callback(undefined as any);
      });

      // Should not throw - EC CA is compatible with ECDSA signature algorithms
      await expect(
        service.issueCertificateFromProfile({
          profileId: mockProfile.id,
          certificateRequest: {
            ...mockCertificateRequest,
            signatureAlgorithm: "ECDSA-SHA256"
          },
          ...mockActorContext
        })
      ).resolves.toBeDefined();
    });

    it("should dynamically support new RSA key sizes", async () => {
      const rsa8192Ca = {
        id: "ca-1",
        projectId: "project-1",
        status: "active",
        name: "RSA 8192 Test CA",
        createdAt: new Date(),
        updatedAt: new Date(),
        enableDirectIssuance: true,
        hasDeleteProtection: false,
        externalCa: undefined,
        internalCa: {
          id: "internal-ca-1",
          parentCaId: null,
          type: "ROOT",
          friendlyName: "RSA 8192 Test CA",
          organization: "Test Org",
          ou: "Test OU",
          country: "US",
          province: "CA",
          locality: "SF",
          commonName: "RSA 8192 Test CA",
          dn: "CN=RSA 8192 Test CA",
          serialNumber: "123",
          maxPathLength: null,
          keyAlgorithm: "RSA_8192", // Future RSA key size
          notBefore: undefined,
          notAfter: undefined,
          activeCaCertId: "cert-123",
          caId: "ca-1",
          crlDistributionPointUrls: [],
          disableManagedCrlDistributionPointUrl: false,
          isOcspEnabled: false,
          ocspGeneration: 0,
          crlValidityDays: 7
        }
      };

      const rsaPolicy = {
        id: "policy-1",
        name: "RSA 8192 Policy",
        createdAt: new Date(),
        updatedAt: new Date(),
        allowWildcardCertificates: true,
        projectId: "project-1",
        description: "RSA 8192 policy for future key sizes",
        signatureAlgorithm: {
          allowedAlgorithms: ["SHA256-RSA"]
        },
        keyAlgorithm: null,
        attributes: [
          {
            type: CertSubjectAttributeType.COMMON_NAME,
            include: CertIncludeType.OPTIONAL,
            value: ["example.com"]
          }
        ],
        subject: undefined,
        sans: undefined,
        keyUsages: undefined,
        extendedKeyUsages: undefined,
        algorithms: undefined,
        validity: undefined
      };

      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(rsa8192Ca);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(rsaPolicy);
      mockIssueCertFromCaResult({
        certificate: "cert",
        certificateChain: "chain",
        issuingCaCertificate: "ca-cert",
        privateKey: "key",
        serialNumber: "123456",
        certificateId: "cert-1",
        commonName: "test.example.com",
        ca: rsa8192Ca as any
      });
      vi.mocked(mockCertificateDAL.findOne).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        return callback(undefined as any);
      });

      // Should not throw - dynamic check supports new RSA key sizes
      await expect(
        service.issueCertificateFromProfile({
          profileId: mockProfile.id,
          certificateRequest: {
            ...mockCertificateRequest,
            signatureAlgorithm: "RSA-SHA256"
          },
          ...mockActorContext
        })
      ).resolves.toBeDefined();
    });

    it("should dynamically support new EC curve types", async () => {
      const newEcCa = {
        id: "ca-1",
        projectId: "project-1",
        status: "active",
        name: "EC secp521r1 Test CA",
        createdAt: new Date(),
        updatedAt: new Date(),
        enableDirectIssuance: true,
        hasDeleteProtection: false,
        externalCa: undefined,
        internalCa: {
          id: "internal-ca-1",
          parentCaId: null,
          type: "ROOT",
          friendlyName: "EC secp521r1 Test CA",
          organization: "Test Org",
          ou: "Test OU",
          country: "US",
          province: "CA",
          locality: "SF",
          commonName: "EC secp521r1 Test CA",
          dn: "CN=EC secp521r1 Test CA",
          serialNumber: "123",
          maxPathLength: null,
          keyAlgorithm: "EC_secp521r1", // Future EC curve
          notBefore: undefined,
          notAfter: undefined,
          activeCaCertId: "cert-123",
          caId: "ca-1",
          crlDistributionPointUrls: [],
          disableManagedCrlDistributionPointUrl: false,
          isOcspEnabled: false,
          ocspGeneration: 0,
          crlValidityDays: 7
        }
      };

      const ecdsaPolicy = {
        id: "policy-1",
        name: "ECDSA secp521r1 Policy",
        createdAt: new Date(),
        updatedAt: new Date(),
        allowWildcardCertificates: true,
        projectId: "project-1",
        description: "ECDSA secp521r1 policy for future EC curves",
        signatureAlgorithm: {
          allowedAlgorithms: ["SHA384-ECDSA"]
        },
        keyAlgorithm: null,
        attributes: [
          {
            type: CertSubjectAttributeType.COMMON_NAME,
            include: CertIncludeType.OPTIONAL,
            value: ["example.com"]
          }
        ],
        subject: undefined,
        sans: undefined,
        keyUsages: undefined,
        extendedKeyUsages: undefined,
        algorithms: undefined,
        validity: undefined
      };

      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(newEcCa);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(ecdsaPolicy);
      mockIssueCertFromCaResult({
        certificate: "cert",
        certificateChain: "chain",
        issuingCaCertificate: "ca-cert",
        privateKey: "key",
        serialNumber: "123456",
        certificateId: "cert-1",
        commonName: "test.example.com",
        ca: newEcCa as any
      });
      vi.mocked(mockCertificateDAL.findOne).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue({
        id: "cert-1",
        serialNumber: "123456",
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
        projectId: "project-1",
        commonName: "test.example.com",
        friendlyName: "Test Algorithm Cert",
        notBefore: new Date(),
        notAfter: new Date(),
        caId: "ca-1",
        certificateTemplateId: "template-1",
        revokedAt: null,
        altNames: null,
        caCertId: null,
        keyUsages: null,
        extendedKeyUsages: null,
        revocationReason: null,
        pkiSubscriberId: null,
        profileId: null,
        source: "issued",
        keySource: "infisical",
        quotaKey: "a".repeat(64),
        orderId: "00000000-0000-0000-0000-000000000000"
      });
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        return callback(undefined as any);
      });

      // Should not throw - dynamic check supports new EC curves
      await expect(
        service.issueCertificateFromProfile({
          profileId: mockProfile.id,
          certificateRequest: {
            ...mockCertificateRequest,
            signatureAlgorithm: "ECDSA-SHA384"
          },
          ...mockActorContext
        })
      ).resolves.toBeDefined();
    });
  });

  describe("renewCertificate", () => {
    const mockOriginalCert = {
      id: "cert-123",
      status: CertStatus.ACTIVE,
      serialNumber: "123456",
      friendlyName: "Test Certificate",
      commonName: "test.example.com",
      notBefore: new Date("2024-01-01"),
      notAfter: new Date("2024-02-01"), // 31 days
      revokedAt: null,
      renewedByCertificateId: null,
      profileId: "profile-123",
      renewBeforeDays: 7,
      caId: "ca-123",
      pkiSubscriberId: null,
      keyUsages: ["digital_signature", "key_agreement"],
      extendedKeyUsages: ["server_auth"],
      altNames: "test.example.com,api.example.com",
      projectId: "project-123",
      createdAt: new Date(),
      updatedAt: new Date(),
      certificatePolicyId: "policy-123",
      revocationReason: null,
      caCertId: null,
      renewedFromCertificateId: null,
      renewalError: null,
      keyAlgorithm: "RSA_2048",
      signatureAlgorithm: "RSA-SHA256",
      source: "issued",
      keySource: "infisical",
      quotaKey: "a".repeat(64),
      orderId: "00000000-0000-0000-0000-000000000000"
    };

    const mockProfile = {
      id: "profile-123",
      projectId: "project-123",
      enrollmentType: EnrollmentType.API,
      issuerType: IssuerType.CA,
      caId: "ca-123",
      certificatePolicyId: "policy-123",
      apiConfig: {
        id: "api-config-123",
        autoRenew: true,
        renewBeforeDays: 14
      },
      createdAt: new Date(),
      updatedAt: new Date(),
      slug: "test-profile",
      description: "Test profile"
    };

    const mockCA = {
      id: "ca-123",
      projectId: "project-123",
      status: CaStatus.ACTIVE,
      createdAt: new Date(),
      updatedAt: new Date(),
      enableDirectIssuance: true,
      hasDeleteProtection: false,
      name: "Test CA",
      requirePolicyForIssuance: false,
      externalCa: undefined,
      parentCaId: null,
      type: "ROOT",
      friendlyName: "Test CA",
      organization: "Test Org",
      ou: "Test OU",
      country: "US",
      province: "CA",
      locality: "SF",
      commonName: "Test CA",
      keyAlgorithm: "RSA_2048",
      notAfter: "2025-01-01T00:00:00Z",
      notBefore: "2024-01-01T00:00:00Z",
      maxPathLength: -1,
      activeCaCertId: "cert-123",
      dn: "CN=Test CA,O=Test Org,OU=Test OU,C=US",
      serialNumber: "123456789",
      internalCa: {
        id: "internal-ca-123",
        parentCaId: null,
        type: "ROOT",
        friendlyName: "Test CA",
        organization: "Test Org",
        ou: "Test OU",
        country: "US",
        province: "CA",
        locality: "SF",
        commonName: "Test CA",
        keyAlgorithm: "RSA_2048",
        notAfter: "2025-01-01T00:00:00Z",
        notBefore: "2024-01-01T00:00:00Z",
        maxPathLength: -1,
        activeCaCertId: "cert-123",
        dn: "CN=Test CA,O=Test Org,OU=Test OU,C=US",
        serialNumber: "123456789",
        crlDistributionPointUrls: [],
        disableManagedCrlDistributionPointUrl: false,
        isOcspEnabled: false,
        ocspGeneration: 0,
        crlValidityDays: 7
      }
    };

    const mockPolicy = {
      id: "policy-123",
      projectId: "project-123",
      name: "Test Policy",
      createdAt: new Date(),
      updatedAt: new Date(),
      allowWildcardCertificates: true,
      algorithms: {
        signature: ["SHA256-RSA", "SHA384-RSA"],
        keyType: ["RSA_2048", "RSA_4096"]
      }
    };

    beforeEach(() => {
      // Mock current date to be within renewal window
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2024-01-26")); // 6 days before cert expires, within renewal window
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    // The renewal flow lets the caller rewrite the common name and SANs, which mints a row under a
    // quota key the org has never held. Renewal is exempt from the caps only while the names are
    // unchanged, because refusing that would let a live certificate expire.
    describe("certificate quota on renewal", () => {
      const AT_CAP = { maxCertificates: 5, maxWildcardCertificates: null };

      const atCap = (plan: Partial<TPlanFeatures> = AT_CAP, total = 5, wildcard = 0) => {
        vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockOriginalCert);
        licenseService.defaultPlan = { ...licenseService.defaultPlan, ...plan };
        vi.mocked(mockCertManagerService.countActiveCertificateQuota).mockResolvedValue({ total, wildcard });
        vi.mocked(mockCertManagerService.getCertificateQuotaKeyStatus).mockResolvedValue({
          isActive: false,
          hasWildcard: false
        });
      };

      it("refuses a renewal that changes the SANs once the certificate cap is reached", async () => {
        atCap();

        await expect(
          service.renewCertificate({
            certificateId: "cert-123",
            ...mockActorContext,
            attributes: {
              altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "brand-new.example.com" }]
            }
          })
        ).rejects.toThrow(/plan limit/i);
      });

      it("refuses a renewal that changes the common name once the certificate cap is reached", async () => {
        atCap();

        await expect(
          service.renewCertificate({
            certificateId: "cert-123",
            ...mockActorContext,
            attributes: { commonName: "brand-new.example.com" }
          })
        ).rejects.toThrow(/plan limit/i);
      });

      it("refuses a renewal that introduces a wildcard on a plan without wildcard support", async () => {
        atCap({ maxCertificates: null, maxWildcardCertificates: 0 }, 0, 0);

        await expect(
          service.renewCertificate({
            certificateId: "cert-123",
            ...mockActorContext,
            attributes: { altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "*.example.com" }] }
          })
        ).rejects.toThrow(/wildcard/i);
      });

      it("never consults the cap when the names are unchanged, so a live certificate cannot be blocked from renewing", async () => {
        atCap();

        // Fails later for want of the issuance mocks; the point is that it gets past the quota gate.
        await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext }).catch(() => undefined);

        expect(mockCertManagerService.countActiveCertificateQuota).not.toHaveBeenCalled();
      });
    });

    describe("certificate request approval policy on renewal", () => {
      const approvalPolicy = {
        id: "approval-policy-1",
        isActive: true,
        scopeType: null,
        scopeId: null,
        bypassForMachineIdentities: true,
        maxRequestTtl: null,
        conditions: { conditions: [{ profileNames: [mockProfile.slug] }] }
      };

      const setupRenewal = (originalCert: typeof mockOriginalCert) => {
        vi.mocked(mockCertificateDAL.findById).mockResolvedValue(originalCert);
        vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(originalCert);
        vi.mocked(mockCertificateDAL.hasRenewalAwaitingApproval).mockResolvedValue(false);
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
        vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
        vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
          isValid: true,
          errors: [],
          warnings: []
        });
        mockCertificateRequestService.createCertificateRequest.mockResolvedValue({
          id: "renewal-req-1",
          createdAt: new Date()
        });
        mockApprovalPolicyService.matchPolicy.mockResolvedValue(approvalPolicy);
        vi.mocked(mockInternalCaService.issueCertFromCa).mockImplementation((async (dto: any) => {
          await dto.onPersisted?.({ ...originalCert, id: "cert-456", serialNumber: "789012" }, {});
          return {
            certificate: "renewed-cert",
            certificateChain: "renewed-chain",
            issuingCaCertificate: "issuing-ca",
            serialNumber: "789012",
            certificateId: "cert-456",
            commonName: "test.example.com",
            ca: mockCA
          };
        }) as any);
      };

      it("holds the renewal of an imported certificate for approval", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });

        const result = await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
        expect(result.certificateRequestId).toBe("renewal-req-1");
        expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
        expect(mockApprovalPolicyService.matchPolicy).toHaveBeenCalledWith(
          ApprovalPolicyType.CertRequest,
          expect.any(String),
          expect.objectContaining({ operation: CertRequestPolicyOperation.Renewal })
        );
        expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            status: CertificateRequestStatus.PENDING_APPROVAL,
            requestedBy: expect.objectContaining({
              actorType: ActorType.USER,
              actorId: "user-123",
              via: CertificateChangeVia.ApprovalRequest
            }) as unknown
          })
        );
        expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
          expect.objectContaining({
            deferApproverNotification: true,
            requesterUserId: "user-123",
            requestData: expect.objectContaining({
              certificateRequestId: "renewal-req-1",
              renewal: expect.objectContaining({ certificateId: "cert-123" })
            })
          })
        );
        expect(mockCertificateRequestDAL.updateById).toHaveBeenCalledWith(
          "renewal-req-1",
          { approvalRequestId: "approval-req-123" },
          {}
        );
      });

      it("holds a renewal that changes the certificate for approval", async () => {
        setupRenewal(mockOriginalCert);

        const result = await service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext,
          attributes: { commonName: "renamed.example.com" }
        });

        expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
        expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
        expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
          expect.objectContaining({
            requestData: expect.objectContaining({
              certificateRequest: expect.objectContaining({ commonName: "renamed.example.com" }),
              renewal: expect.objectContaining({
                attributes: { commonName: "renamed.example.com" },
                certificateName: mockOriginalCert.commonName
              })
            }),
            justification: `Certificate renewal request for ${mockOriginalCert.commonName}`
          })
        );
      });

      it("refuses a renewal into a composite key under a classical CA before holding it for approval", async () => {
        setupRenewal({ ...mockOriginalCert, keyUsages: ["digital_signature"] });

        await expect(
          service.renewCertificate({
            certificateId: "cert-123",
            ...mockActorContext,
            attributes: { keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512 }
          })
        ).rejects.toThrow(/Only a composite certificate authority can issue MLDSA65-ECDSA-P256-SHA512 keys/);
        expect(mockCertificateRequestService.createCertificateRequest).not.toHaveBeenCalled();
        expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
      });

      it("names a held renewal of a certificate with no common name or SANs by its profile", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported, commonName: "", altNames: "" });

        await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        const [{ requestData, justification }] = mockApprovalPolicyService.createRequestFromPolicy.mock.calls[0] as [
          { requestData: { renewal: { certificateName?: string } }; justification: string }
        ];
        expect(requestData.renewal.certificateName).toBeUndefined();
        expect(justification).toBe(`Certificate renewal request for ${mockProfile.slug}`);
      });

      it("names a held renewal of a certificate with no common name by its first SAN", async () => {
        setupRenewal({
          ...mockOriginalCert,
          source: CertificateSource.Imported,
          commonName: "",
          altNames: "a.example.com, b.example.com"
        });

        await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
          expect.objectContaining({
            requestData: expect.objectContaining({
              renewal: expect.objectContaining({ certificateName: "a.example.com" })
            }),
            justification: "Certificate renewal request for a.example.com"
          })
        );
      });

      it("notifies approvers only after the renewal transaction commits", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        const events: string[] = [];
        const notifyApprovers = vi.fn(async () => {
          events.push("notify");
        });
        mockApprovalPolicyService.createRequestFromPolicy.mockResolvedValue({
          request: { id: "approval-req-123", steps: [] },
          notifyApprovers
        } as never);
        const runTransaction = vi.mocked(mockCertificateDAL.transaction).getMockImplementation()!;
        vi.mocked(mockCertificateDAL.transaction).mockImplementation((async (callback: never) => {
          const result = await runTransaction(callback);
          events.push("commit");
          return result;
        }) as never);

        await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(events).toEqual(["commit", "notify"]);
      });

      it("holds a renewal that only changes the type of a subject alternative name", async () => {
        setupRenewal(mockOriginalCert);

        const result = await service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext,
          attributes: {
            altNames: [
              { type: CertSubjectAlternativeNameType.EMAIL, value: "test.example.com" },
              { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" }
            ]
          }
        });

        expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
      });

      it("renews an unchanged certificate it issued without asking for approval", async () => {
        setupRenewal(mockOriginalCert);

        const result = await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(result.status).toBe(CertificateRequestStatus.ISSUED);
        expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
      });

      const profileDefaultExtension = { oid: "1.3.6.1.4.1.55555.1", critical: false, value: "DARkZW1v" };

      it("holds a renewal that would add a custom extension the certificate does not carry", async () => {
        setupRenewal(mockOriginalCert);
        vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
          isValid: true,
          errors: [],
          warnings: [],
          resolvedCustomExtensions: [profileDefaultExtension]
        } as never);

        const result = await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
        expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
      });

      it("renews without approval when the certificate already carries the same custom extensions", async () => {
        setupRenewal({
          ...mockOriginalCert,
          customExtensions: [{ ...profileDefaultExtension, displayValue: "demo" }]
        } as never);
        vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
          isValid: true,
          errors: [],
          warnings: [],
          resolvedCustomExtensions: [profileDefaultExtension]
        } as never);

        const result = await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(result.status).toBe(CertificateRequestStatus.ISSUED);
        expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
      });

      it("renews without approval when the submitted attributes match the certificate", async () => {
        setupRenewal(mockOriginalCert);

        const result = await service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext,
          attributes: { commonName: "test.example.com" }
        });

        expect(result.status).toBe(CertificateRequestStatus.ISSUED);
        expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
      });

      it("lets a machine identity bypass approval when the policy allows it", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });

        const result = await service.renewCertificate({
          certificateId: "cert-123",
          actor: {
            ...mockActorContext.actor,
            principal: { type: ActorType.IDENTITY, id: "identity-123", authMethod: AuthMethod.EMAIL }
          } as unknown as TActorContext
        });

        expect(result.status).toBe(CertificateRequestStatus.ISSUED);
        expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
      });

      it("refuses a second renewal while one is waiting for approval", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        vi.mocked(mockCertificateDAL.hasRenewalAwaitingApproval).mockResolvedValue(true);

        const renewal = service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });
        await expect(renewal).rejects.toThrow(/already waiting for approval/);
        await expect(renewal).rejects.toBeInstanceOf(RenewalAwaitingApprovalError);
        await expect(renewal).rejects.toBeInstanceOf(BadRequestError);
        expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
      });

      const holdAndReadSnapshot = async () => {
        await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });
        const [{ requestData }] = mockApprovalPolicyService.createRequestFromPolicy.mock.calls[0] as [
          { requestData: { certificateRequest: Record<string, unknown> } }
        ];
        vi.clearAllMocks();
        return JSON.parse(JSON.stringify(requestData.certificateRequest)) as never;
      };

      it("issues an approved renewal on the request the approver reviewed", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        const reviewedCertificateRequest = await holdAndReadSnapshot();
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        mockCertificateRequestDAL.updateById.mockResolvedValue({ id: "held-req-1", createdAt: new Date() });

        const result = await service.renewApprovedCertificate({
          certificateRequestId: "held-req-1",
          requestedBy: approvalRequester,
          organizationId: "org-123",
          renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New, caId: "ca-123" },
          reviewedCertificateRequest
        });

        expect(result.status).toBe(CertificateRequestStatus.ISSUED);
        expect(mockApprovalPolicyService.matchPolicy).not.toHaveBeenCalled();
        expect(mockCertificateRequestService.createCertificateRequest).not.toHaveBeenCalled();
        expect(mockCertificateRequestDAL.updateById).toHaveBeenCalledWith(
          "held-req-1",
          expect.objectContaining({ status: CertificateRequestStatus.PENDING }),
          undefined
        );
        expect(mockCertificateRequestDAL.attachCertificate).toHaveBeenCalledWith("held-req-1", "cert-456", {});
      });

      it("records the approval's requester on a held renewal that has none, as one held before an upgrade", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        const reviewedCertificateRequest = await holdAndReadSnapshot();
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        mockCertificateRequestDAL.findById.mockResolvedValue({ id: "held-req-1", requestedVia: null });
        mockCertificateRequestDAL.updateById.mockResolvedValue({ id: "held-req-1", createdAt: new Date() });

        await service.renewApprovedCertificate({
          certificateRequestId: "held-req-1",
          requestedBy: approvalRequester,
          organizationId: "org-123",
          renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New, caId: "ca-123" },
          reviewedCertificateRequest
        });

        expect(mockCertificateRequestDAL.updateById).toHaveBeenCalledWith(
          "held-req-1",
          expect.objectContaining({
            requestedByActorType: ActorType.USER,
            requestedByActorId: "user-requester",
            requestedVia: CertificateChangeVia.ApprovalRequest
          }),
          undefined
        );
      });

      it("keeps the requester a held renewal already records", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        const reviewedCertificateRequest = await holdAndReadSnapshot();
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        mockCertificateRequestDAL.findById.mockResolvedValue({
          id: "held-req-1",
          requestedVia: CertificateChangeVia.ApprovalRequest
        });
        mockCertificateRequestDAL.updateById.mockResolvedValue({ id: "held-req-1", createdAt: new Date() });

        await service.renewApprovedCertificate({
          certificateRequestId: "held-req-1",
          requestedBy: approvalRequester,
          organizationId: "org-123",
          renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New, caId: "ca-123" },
          reviewedCertificateRequest
        });

        expect(mockCertificateRequestDAL.updateById).toHaveBeenCalledWith(
          "held-req-1",
          expect.not.objectContaining({ requestedByActorType: expect.anything() as unknown }),
          undefined
        );
      });

      it("copies the certificate's metadata to a held renewal once, when it is held", async () => {
        const tags = [{ key: "team", value: "payments", orgId: "org-123" }];
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        mockResourceMetadataDAL.find.mockResolvedValue(tags);
        await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });
        expect(mockResourceMetadataDAL.insertMany).toHaveBeenCalledWith(
          [expect.objectContaining({ key: "team", certificateRequestId: "renewal-req-1" })],
          {}
        );
        vi.clearAllMocks();
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        const reviewedCertificateRequest = await holdAndReadSnapshot();
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        mockResourceMetadataDAL.find.mockResolvedValue(tags);
        mockCertificateRequestDAL.updateById.mockResolvedValue({ id: "held-req-1", createdAt: new Date() });

        await service.renewApprovedCertificate({
          certificateRequestId: "held-req-1",
          requestedBy: approvalRequester,
          organizationId: "org-123",
          renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New, caId: "ca-123" },
          reviewedCertificateRequest
        });

        const insertedRows = mockResourceMetadataDAL.insertMany.mock.calls.flatMap(([rows]) => rows as object[]);
        expect(insertedRows).toEqual([expect.objectContaining({ key: "team", certificateId: "cert-456" })]);
        expect(insertedRows).not.toContainEqual(expect.objectContaining({ certificateRequestId: expect.anything() }));
      });

      it("replaces a held external renewal's tags with the certificate's current tags when it is approved", async () => {
        const externalCa = {
          ...mockCA,
          internalCa: undefined,
          externalCa: { id: "ext-ca-1", type: CaType.ACME, configuration: {} }
        } as any;
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(externalCa);
        const reviewedCertificateRequest = await holdAndReadSnapshot();
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(externalCa);
        mockResourceMetadataDAL.find.mockResolvedValue([{ key: "team", value: "billing", orgId: "org-123" }]);
        mockCertificateRequestDAL.updateById.mockResolvedValue({ id: "held-req-1", createdAt: new Date() });

        await service.renewApprovedCertificate({
          certificateRequestId: "held-req-1",
          requestedBy: approvalRequester,
          organizationId: "org-123",
          renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New, caId: "ca-123" },
          reviewedCertificateRequest
        });

        expect(mockResourceMetadataDAL.delete).toHaveBeenCalledWith({ certificateRequestId: "held-req-1" }, {});
        expect(mockResourceMetadataDAL.insertMany).toHaveBeenCalledWith(
          [expect.objectContaining({ key: "team", value: "billing", certificateRequestId: "held-req-1" })],
          {}
        );
        expect(mockResourceMetadataDAL.delete.mock.invocationCallOrder[0]).toBeLessThan(
          mockResourceMetadataDAL.insertMany.mock.invocationCallOrder[0]
        );
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).toHaveBeenCalledWith(
          expect.objectContaining({ certificateRequestId: "held-req-1" })
        );
      });

      it("applies an approved renewal to the certificate that replaced the original while it waited", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        const reviewedCertificateRequest = await holdAndReadSnapshot();
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        vi.mocked(mockCertificateDAL.findById).mockImplementation((async (id: string) =>
          id === "cert-123"
            ? { ...mockOriginalCert, source: CertificateSource.Imported, renewedByCertificateId: "cert-200" }
            : { ...mockOriginalCert, id, source: CertificateSource.Imported }) as never);
        mockCertificateRequestDAL.updateById.mockResolvedValue({ id: "held-req-1", createdAt: new Date() });

        const result = await service.renewApprovedCertificate({
          certificateRequestId: "held-req-1",
          requestedBy: approvalRequester,
          organizationId: "org-123",
          renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New, caId: "ca-123" },
          reviewedCertificateRequest
        });

        expect(result.status).toBe(CertificateRequestStatus.ISSUED);
        expect(mockCertificateDAL.updateById).toHaveBeenCalledWith(
          "cert-200",
          expect.objectContaining({ renewedByCertificateId: "cert-456" }),
          expect.anything()
        );
      });

      it("refuses an approved renewal when the profile moved to another certificate authority", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        const reviewedCertificateRequest = await holdAndReadSnapshot();
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });

        await expect(
          service.renewApprovedCertificate({
            certificateRequestId: "held-req-1",
            requestedBy: approvalRequester,
            organizationId: "org-123",
            renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New, caId: "ca-old" },
            reviewedCertificateRequest
          })
        ).rejects.toThrow(/different certificate authority/);
        expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
      });

      it("records the issuing certificate authority on a held renewal", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });

        await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
          expect.objectContaining({
            requestData: expect.objectContaining({ renewal: expect.objectContaining({ caId: "ca-123" }) })
          })
        );
      });

      it("records the name of the certificate being renewed on a held renewal", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });

        await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
          expect.objectContaining({
            requestData: expect.objectContaining({
              renewal: expect.objectContaining({ certificateName: mockOriginalCert.commonName })
            }),
            justification: `Certificate renewal request for ${mockOriginalCert.commonName}`
          })
        );
      });

      it("refuses an approved renewal that no longer matches what was reviewed", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        const reviewedCertificateRequest = await holdAndReadSnapshot();
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });

        await expect(
          service.renewApprovedCertificate({
            certificateRequestId: "held-req-1",
            requestedBy: approvalRequester,
            organizationId: "org-123",
            renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New, caId: "ca-123" },
            reviewedCertificateRequest: {
              ...(reviewedCertificateRequest as object),
              commonName: "other.example.com"
            } as never
          })
        ).rejects.toThrow(/no longer matches what was approved/);
        expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
      });

      it("refuses an approved self-signed renewal when the certificate was renewed while it waited", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        const reviewedCertificateRequest = await holdAndReadSnapshot();
        setupRenewal({
          ...mockOriginalCert,
          source: CertificateSource.Imported,
          renewedByCertificateId: "cert-999" as never
        });
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
          ...mockProfile,
          issuerType: IssuerType.SELF_SIGNED,
          caId: null
        } as never);

        await expect(
          service.renewApprovedCertificate({
            certificateRequestId: "held-req-1",
            requestedBy: approvalRequester,
            organizationId: "org-123",
            renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New, caId: "ca-123" },
            reviewedCertificateRequest
          })
        ).rejects.toThrow(/renewed or revoked while this renewal waited/);
      });

      it("refuses an approved renewal from a certificate authority once the certificate has expired", async () => {
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        const reviewedCertificateRequest = await holdAndReadSnapshot();
        const shift = mockOriginalCert.notAfter.getTime() - new Date("2024-01-20").getTime();
        setupRenewal({
          ...mockOriginalCert,
          source: CertificateSource.Imported,
          notBefore: new Date(mockOriginalCert.notBefore.getTime() - shift),
          notAfter: new Date(mockOriginalCert.notAfter.getTime() - shift)
        });

        await expect(
          service.renewApprovedCertificate({
            certificateRequestId: "held-req-1",
            requestedBy: approvalRequester,
            organizationId: "org-123",
            renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New, caId: "ca-123" },
            reviewedCertificateRequest
          })
        ).rejects.toThrow(/already expired/);
        expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
      });

      it("renews an approved self-signed certificate that expired while the renewal waited", async () => {
        const selfSignedProfile = { ...mockProfile, issuerType: IssuerType.SELF_SIGNED, caId: null } as never;
        setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(selfSignedProfile);
        const reviewedCertificateRequest = await holdAndReadSnapshot();
        const shift = mockOriginalCert.notAfter.getTime() - new Date("2024-01-20").getTime();
        setupRenewal({
          ...mockOriginalCert,
          source: CertificateSource.Imported,
          notBefore: new Date(mockOriginalCert.notBefore.getTime() - shift),
          notAfter: new Date(mockOriginalCert.notAfter.getTime() - shift)
        });
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(selfSignedProfile);
        vi.mocked(mockCertificateDAL.create).mockResolvedValue({ ...mockOriginalCert, id: "cert-456" } as never);
        mockCertificateRequestDAL.updateById.mockResolvedValue({ id: "held-req-1", createdAt: new Date() });

        const result = await service.renewApprovedCertificate({
          certificateRequestId: "held-req-1",
          requestedBy: approvalRequester,
          organizationId: "org-123",
          renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New },
          reviewedCertificateRequest
        });

        expect(result.status).toBe(CertificateRequestStatus.ISSUED);
      });

      it("lets a self-signed renewal onto a composite key default to the key's own signature algorithm", async () => {
        const selfSignedProfile = { ...mockProfile, issuerType: IssuerType.SELF_SIGNED, caId: null } as never;
        setupRenewal({ ...mockOriginalCert, caId: null } as never);
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(selfSignedProfile);

        const outcome = await service
          .renewCertificate({
            certificateId: "cert-123",
            renewalKeySource: CertificateRenewalKeySource.New,
            attributes: {
              keyAlgorithm: CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512,
              keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE]
            },
            ...mockActorContext
          })
          .catch((error: Error) => error);

        expect((outcome as Error).message).toMatch(/requires approval/);
      });

      it("checks the policy against the signature a self-signed renewal off a composite key actually gets", async () => {
        const selfSignedProfile = { ...mockProfile, issuerType: IssuerType.SELF_SIGNED, caId: null } as never;
        setupRenewal({
          ...mockOriginalCert,
          caId: null,
          keyAlgorithm: CertKeyAlgorithm.MLDSA44_ECDSA_P256_SHA256,
          signatureAlgorithm: CertSignatureAlgorithm.MLDSA44_ECDSA_P256_SHA256
        } as never);
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(selfSignedProfile);
        vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockImplementation(
          (_policy, request) =>
            (request.signatureAlgorithm === CertSignatureAlgorithm.MLDSA44_ECDSA_P256_SHA256
              ? { isValid: true, errors: [], warnings: [] }
              : { isValid: false, errors: ["Signature algorithm not allowed"], warnings: [] }) as never
        );

        await expect(
          service.renewCertificate({
            certificateId: "cert-123",
            renewalKeySource: CertificateRenewalKeySource.New,
            attributes: { keyAlgorithm: CertKeyAlgorithm.RSA_2048 },
            ...mockActorContext
          })
        ).rejects.toThrow(/Signature algorithm not allowed/);
        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA256 }),
          expect.anything()
        );
      });

      it.each([
        [CertKeyAlgorithm.ECDSA_P384, CertSignatureAlgorithm.ECDSA_SHA256],
        [CertKeyAlgorithm.ML_DSA_65, CertSignatureAlgorithm.ML_DSA_65]
      ])(
        "labels a self-signed renewal off a composite key onto %s with the signature it gets",
        async (keyAlgorithm, expectedSignature) => {
          const selfSignedProfile = { ...mockProfile, issuerType: IssuerType.SELF_SIGNED, caId: null } as never;
          setupRenewal({
            ...mockOriginalCert,
            caId: null,
            keyAlgorithm: CertKeyAlgorithm.MLDSA44_ECDSA_P256_SHA256,
            signatureAlgorithm: CertSignatureAlgorithm.MLDSA44_ECDSA_P256_SHA256
          } as never);
          vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(selfSignedProfile);

          await service
            .renewCertificate({
              certificateId: "cert-123",
              renewalKeySource: CertificateRenewalKeySource.New,
              attributes: { keyAlgorithm },
              ...mockActorContext
            })
            .catch(() => undefined);

          expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ signatureAlgorithm: expectedSignature }),
            expect.anything()
          );
        }
      );

      it("checks the key a self-signed renewal derives from its signature when the original key is unrecognized", async () => {
        const selfSignedProfile = { ...mockProfile, issuerType: IssuerType.SELF_SIGNED, caId: null } as never;
        setupRenewal({
          ...mockOriginalCert,
          caId: null,
          keyAlgorithm: "ED25519",
          signatureAlgorithm: "ED25519"
        } as never);
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(selfSignedProfile);
        vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
          isValid: false,
          errors: ["Key algorithm not allowed"],
          warnings: []
        } as never);

        await expect(
          service.renewCertificate({
            certificateId: "cert-123",
            renewalKeySource: CertificateRenewalKeySource.New,
            attributes: { signatureAlgorithm: CertSignatureAlgorithm.ML_DSA_65 },
            ...mockActorContext
          })
        ).rejects.toThrow(/Key algorithm not allowed/);
        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ keyAlgorithm: CertKeyAlgorithm.ML_DSA_65 }),
          expect.anything()
        );
      });

      it("still renews a self-signed certificate from an RSA key onto an ECDSA key, as before composite keys", async () => {
        const selfSignedProfile = { ...mockProfile, issuerType: IssuerType.SELF_SIGNED, caId: null } as never;
        setupRenewal({ ...mockOriginalCert, caId: null } as never);
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(selfSignedProfile);

        const outcome = await service
          .renewCertificate({
            certificateId: "cert-123",
            renewalKeySource: CertificateRenewalKeySource.New,
            attributes: { keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 },
            ...mockActorContext
          })
          .catch((error: Error) => error);

        expect((outcome as Error).message).toMatch(/requires approval/);
      });

      it("refuses a self-signed renewal that asks for a signature its new key can't produce", async () => {
        const selfSignedProfile = { ...mockProfile, issuerType: IssuerType.SELF_SIGNED, caId: null } as never;
        setupRenewal({ ...mockOriginalCert, caId: null } as never);
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(selfSignedProfile);

        await expect(
          service.renewCertificate({
            certificateId: "cert-123",
            renewalKeySource: CertificateRenewalKeySource.New,
            attributes: {
              keyAlgorithm: CertKeyAlgorithm.RSA_2048,
              signatureAlgorithm: CertSignatureAlgorithm.MLDSA44_ECDSA_P256_SHA256
            },
            ...mockActorContext
          })
        ).rejects.toThrow("can't produce a MLDSA44-ECDSA-P256-SHA256 signature");
      });

      it("stops automatic renewal of an imported certificate when its renewal is rejected", async () => {
        vi.mocked(mockCertificateDAL.findById).mockResolvedValue({
          ...mockOriginalCert,
          source: CertificateSource.Imported
        });

        await service.recordRejectedRenewal("cert-123", { raisedByAutoRenewal: false });

        expect(mockCertificateDAL.updateById).toHaveBeenCalledWith("cert-123", {
          renewalError: expect.stringContaining("was rejected")
        });
      });

      it("keeps automatic renewal of an issued certificate when a renewal someone asked for is rejected", async () => {
        vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockOriginalCert);

        await service.recordRejectedRenewal("cert-123", { raisedByAutoRenewal: false });

        expect(mockCertificateDAL.updateById).not.toHaveBeenCalled();
      });

      it("stops automatic renewal of an issued certificate when an automatic renewal is rejected", async () => {
        vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockOriginalCert);

        await service.recordRejectedRenewal("cert-123", { raisedByAutoRenewal: true });

        expect(mockCertificateDAL.updateById).toHaveBeenCalledWith("cert-123", {
          renewalError: expect.stringContaining("was rejected")
        });
      });

      describe("when a Renewal policy covers the certificate", () => {
        const alwaysPolicy = {
          ...approvalPolicy,
          constraints: { version: 1, constraints: { operation: CertRequestPolicyOperation.Renewal } }
        };

        it("holds an unchanged manual renewal of a certificate it issued", async () => {
          setupRenewal(mockOriginalCert);
          mockApprovalPolicyService.matchPolicy.mockResolvedValue(alwaysPolicy);

          const result = await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

          expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
          expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
          expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
            expect.objectContaining({
              requesterUserId: "user-123",
              requestData: expect.objectContaining({
                renewal: expect.objectContaining({ certificateId: "cert-123", raisedByAutoRenewal: false })
              })
            })
          );
        });

        it("holds an automatic renewal", async () => {
          setupRenewal(mockOriginalCert);
          mockApprovalPolicyService.matchPolicy.mockResolvedValue(alwaysPolicy);

          const result = await service.renewCertificate({
            certificateId: "cert-123",
            internal: true
          });

          expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
          expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
          expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
            expect.objectContaining({
              requesterUserId: null,
              machineIdentityId: null,
              requestData: expect.objectContaining({ renewal: expect.objectContaining({ raisedByAutoRenewal: true }) })
            })
          );
        });

        it("lets a machine identity renew without approval when the policy allows it", async () => {
          setupRenewal(mockOriginalCert);
          mockApprovalPolicyService.matchPolicy.mockResolvedValue({
            ...alwaysPolicy,
            bypassForMachineIdentities: true
          });

          const result = await service.renewCertificate({
            certificateId: "cert-123",
            ...mockIdentityActorContext
          });

          expect(result.status).toBe(CertificateRequestStatus.ISSUED);
          expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
        });

        it("holds a machine identity's renewal when the policy doesn't let it bypass approval", async () => {
          setupRenewal(mockOriginalCert);
          mockApprovalPolicyService.matchPolicy.mockResolvedValue({
            ...alwaysPolicy,
            bypassForMachineIdentities: false
          });

          const result = await service.renewCertificate({
            certificateId: "cert-123",
            ...mockIdentityActorContext
          });

          expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
          expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
            expect.objectContaining({
              machineIdentityId: "identity-123",
              requestData: expect.objectContaining({ renewal: expect.objectContaining({ raisedByAutoRenewal: false }) })
            })
          );
        });

        describe("and an Issuance policy covers it too, while the Renewal policy lets machine identities bypass it", () => {
          const issuancePolicy = {
            ...approvalPolicy,
            id: "issuance-policy-1",
            bypassForMachineIdentities: false,
            constraints: { version: 1, constraints: { operation: CertRequestPolicyOperation.Issuance } }
          };

          const coverWith = (issuance: typeof issuancePolicy | null) =>
            mockApprovalPolicyService.matchPolicy.mockImplementation(
              async (
                _type: ApprovalPolicyType,
                _projectId: string,
                inputs: { operation?: CertRequestPolicyOperation }
              ) =>
                inputs.operation === CertRequestPolicyOperation.Renewal
                  ? { ...alwaysPolicy, bypassForMachineIdentities: true }
                  : issuance
            );

          const renewAsMachineIdentity = (attributes?: { commonName: string }) =>
            service.renewCertificate({
              certificateId: "cert-123",
              ...mockIdentityActorContext,
              attributes
            });

          it("holds a machine identity's renewal that changes the certificate under the Issuance policy", async () => {
            setupRenewal(mockOriginalCert);
            coverWith(issuancePolicy);

            const result = await renewAsMachineIdentity({ commonName: "renamed.example.com" });

            expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
            expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
            expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
              expect.objectContaining({
                policy: expect.objectContaining({ id: "issuance-policy-1" }),
                machineIdentityId: "identity-123"
              })
            );
          });

          it("lets a machine identity's unchanged renewal through without approval", async () => {
            setupRenewal(mockOriginalCert);
            coverWith(issuancePolicy);

            const result = await renewAsMachineIdentity();

            expect(result.status).toBe(CertificateRequestStatus.ISSUED);
            expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
          });

          it("lets a machine identity's renewal that changes the certificate through when the Issuance policy lets machine identities bypass it too", async () => {
            setupRenewal(mockOriginalCert);
            coverWith({ ...issuancePolicy, bypassForMachineIdentities: true });

            const result = await renewAsMachineIdentity({ commonName: "renamed.example.com" });

            expect(result.status).toBe(CertificateRequestStatus.ISSUED);
            expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
          });

          it("holds a machine identity's renewal from a CSR under the Issuance policy", async () => {
            setupRenewal(mockOriginalCert);
            coverWith(issuancePolicy);

            const result = await service.renewCertificate({
              certificateId: "cert-123",
              ...mockIdentityActorContext,
              renewalKeySource: CertificateRenewalKeySource.Csr,
              csr: "-----BEGIN CERTIFICATE REQUEST-----\nrenewal\n-----END CERTIFICATE REQUEST-----"
            });

            expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
            expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
            expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
              expect.objectContaining({
                policy: expect.objectContaining({ id: "issuance-policy-1" }),
                machineIdentityId: "identity-123"
              })
            );
          });

          it("holds a machine identity's unchanged renewal of an imported certificate under the Issuance policy", async () => {
            setupRenewal({ ...mockOriginalCert, source: CertificateSource.Imported });
            coverWith(issuancePolicy);

            const result = await renewAsMachineIdentity();

            expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
            expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
            expect(mockApprovalPolicyService.createRequestFromPolicy).toHaveBeenCalledWith(
              expect.objectContaining({
                policy: expect.objectContaining({ id: "issuance-policy-1" }),
                machineIdentityId: "identity-123"
              })
            );
          });

          it("lets a machine identity's renewal that changes the certificate through when no Issuance policy covers the profile", async () => {
            setupRenewal(mockOriginalCert);
            coverWith(null);

            const result = await renewAsMachineIdentity({ commonName: "renamed.example.com" });

            expect(result.status).toBe(CertificateRequestStatus.ISSUED);
            expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
            expect(mockApprovalPolicyService.matchPolicy).toHaveBeenCalledWith(
              ApprovalPolicyType.CertRequest,
              expect.anything(),
              expect.objectContaining({ operation: CertRequestPolicyOperation.Issuance })
            );
          });
        });

        it("issues the approved renewal without holding it again", async () => {
          setupRenewal(mockOriginalCert);
          mockApprovalPolicyService.matchPolicy.mockResolvedValue(alwaysPolicy);
          const reviewedCertificateRequest = await holdAndReadSnapshot();
          setupRenewal(mockOriginalCert);
          mockApprovalPolicyService.matchPolicy.mockResolvedValue(alwaysPolicy);
          mockCertificateRequestDAL.updateById.mockResolvedValue({ id: "held-req-1", createdAt: new Date() });

          const result = await service.renewApprovedCertificate({
            certificateRequestId: "held-req-1",
            requestedBy: approvalRequester,
            organizationId: "org-123",
            renewal: { certificateId: "cert-123", renewalKeySource: CertificateRenewalKeySource.New, caId: "ca-123" },
            reviewedCertificateRequest
          });

          expect(result.status).toBe(CertificateRequestStatus.ISSUED);
          expect(result.originalCertificateId).toBe("cert-123");
          expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
          expect(mockInternalCaService.issueCertFromCa).toHaveBeenCalled();
        });
      });

      it.each([
        ["an Issuance policy", { version: 1, constraints: { operation: CertRequestPolicyOperation.Issuance } }],
        ["a policy stored without a type", { version: 1, constraints: {} }]
      ])("renews an unchanged certificate it issued without approval under %s", async (_, constraints) => {
        setupRenewal(mockOriginalCert);
        mockApprovalPolicyService.matchPolicy.mockResolvedValue({ ...approvalPolicy, constraints });

        const result = await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(result.status).toBe(CertificateRequestStatus.ISSUED);
        expect(mockApprovalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
      });
    });

    describe("reusing the key pair when Infisical has no private key", () => {
      const STORED_CSR = "-----BEGIN CERTIFICATE REQUEST-----\nstored\n-----END CERTIFICATE REQUEST-----";
      const caOfType = (type: CaType) =>
        type === CaType.INTERNAL
          ? mockCA
          : { ...mockCA, internalCa: undefined, externalCa: { id: "ext-ca-1", type, configuration: {} } };

      const setupKeylessRenewal = ({
        caType,
        importedCsr,
        requestCsr = null
      }: {
        caType: CaType;
        importedCsr: string | null;
        requestCsr?: string | null;
      }) => {
        vi.mocked(extractCertificateRequestFromCSR).mockReturnValue({
          commonName: "test.example.com",
          subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "test.example.com" }]
        });
        vi.mocked(mockCertificateDAL.findById).mockResolvedValue({ ...mockOriginalCert, source: "imported" });
        vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue(undefined as any);
        vi.mocked(mockCertificateDAL.getOriginatingRequestByCertId).mockResolvedValue({
          enrollmentType: null,
          csr: requestCsr,
          exists: Boolean(requestCsr),
          commonName: null,
          organization: null,
          organizationalUnit: null,
          country: null,
          state: null,
          locality: null,
          domainComponents: null,
          altNames: null,
          keyUsages: null,
          extendedKeyUsages: null,
          customExtensions: null,
          keyAlgorithm: null,
          signatureAlgorithm: null
        });
        vi.mocked(mockCertificateBodyDAL.findOne).mockResolvedValue(
          importedCsr ? ({ id: "body-123", certId: "cert-123", importedCsr } as any) : (undefined as any)
        );
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(caOfType(caType) as any);
        vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
        vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
          isValid: true,
          errors: [],
          warnings: []
        } as any);
      };

      const reuse = (attributes?: Record<string, unknown>) =>
        service.renewCertificate({
          certificateId: "cert-123",
          renewalKeySource: CertificateRenewalKeySource.Reuse,
          ...(attributes && { attributes }),
          ...mockActorContext
        });

      describe("when the stored request holds a SAN with no ASCII form", () => {
        const setupUnconvertibleStoredSan = async () => {
          setupKeylessRenewal({ caType: CaType.INTERNAL, importedCsr: null, requestCsr: STORED_CSR });
          const originating = await mockCertificateDAL.getOriginatingRequestByCertId("cert-123");
          vi.mocked(mockCertificateDAL.getOriginatingRequestByCertId).mockResolvedValue({
            ...originating,
            altNames: [{ type: CertSubjectAlternativeNameType.EMAIL, value: "josé@example.com" }]
          });
          vi.mocked(mockCertificateDAL.transaction).mockImplementation(
            async (callback: (tx: any) => Promise<unknown>) => callback({})
          );
        };

        it("refuses a caller who may not renew without quoting the stored SAN or recording an error", async () => {
          await setupUnconvertibleStoredSan();
          vi.mocked(mockProjectPermissionService.getProjectPermission).mockRejectedValue(
            new ForbiddenRequestError({ message: "denied" })
          );

          await expect(reuse()).rejects.toThrow(ForbiddenRequestError);
          expect(mockCertificateDAL.updateById).not.toHaveBeenCalledWith("cert-123", {
            renewalError: expect.anything() as unknown
          });
        });

        it("records a renewal error so automatic renewal stops retrying it", async () => {
          await setupUnconvertibleStoredSan();

          await expect(reuse()).rejects.toThrow(/needs an ASCII username/);
          expect(mockCertificateDAL.updateById).toHaveBeenCalledWith("cert-123", {
            renewalError: expect.stringContaining("needs an ASCII username") as unknown
          });
        });
      });

      it("refuses a caller who may not renew before reading the imported certificate's body", async () => {
        setupKeylessRenewal({ caType: CaType.INTERNAL, importedCsr: STORED_CSR });
        vi.mocked(mockCertificateBodyDAL.findOne).mockResolvedValue({
          id: "body-123",
          certId: "cert-123",
          importedCsr: STORED_CSR,
          encryptedCertificate: Buffer.from("encrypted")
        } as any);
        vi.mocked(mockProjectPermissionService.getProjectPermission).mockRejectedValue(
          new ForbiddenRequestError({ message: "denied" })
        );

        await expect(reuse()).rejects.toThrow(ForbiddenRequestError);
        expect(mockKmsKeyService.decryptWithKmsKey).not.toHaveBeenCalled();
      });

      it.each(Object.values(CaType).filter((type) => type !== CaType.AWS_ACM_PUBLIC_CA))(
        "renews a %s certificate as a CSR renewal from the CSR supplied at import",
        async (caType) => {
          setupKeylessRenewal({ caType, importedCsr: STORED_CSR });

          await reuse(caType === CaType.ZEROSSL ? { ttl: "90d" } : undefined).catch(() => undefined);

          expect(extractCertificateRequestFromCSR).toHaveBeenCalledWith(STORED_CSR);
          expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(
            expect.objectContaining({ csr: STORED_CSR, commonName: "test.example.com" })
          );
        }
      );

      it("checks the SAN types the imported certificate encodes when renewal keeps its names", async () => {
        setupKeylessRenewal({ caType: CaType.DIGICERT, importedCsr: STORED_CSR });
        const keys = await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
          "sign",
          "verify"
        ]);
        const importedCertificate = await x509.X509CertificateGenerator.createSelfSigned({
          serialNumber: "01",
          name: "CN=test.example.com",
          keys,
          signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
          extensions: [new x509.SubjectAlternativeNameExtension([{ type: "email", value: "a.example.com" }])]
        });
        vi.mocked(mockCertificateBodyDAL.findOne).mockResolvedValue({
          id: "body-123",
          certId: "cert-123",
          importedCsr: STORED_CSR,
          encryptedCertificate: Buffer.from("encrypted")
        } as any);
        mockKmsKeyService.decryptWithKmsKey.mockResolvedValue(
          vi.fn().mockResolvedValue(Buffer.from(importedCertificate.rawData))
        );
        vi.mocked(extractCsrEncodedNames).mockReturnValue({ subjectAttributes: [], subjectAlternativeNames: [] });

        await reuse().catch(() => undefined);

        const [, , options] = vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mock.calls[0];
        expect(options?.encodedNames?.subjectAlternativeNames).toContainEqual({
          type: CertSubjectAlternativeNameType.EMAIL,
          value: "a.example.com"
        });
      });

      it("leaves out the imported certificate's SANs when the CA signs the stored CSR as sent", async () => {
        setupKeylessRenewal({ caType: CaType.ADCS, importedCsr: STORED_CSR });
        const keys = await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
          "sign",
          "verify"
        ]);
        const importedCertificate = await x509.X509CertificateGenerator.createSelfSigned({
          serialNumber: "01",
          name: "CN=test.example.com",
          keys,
          signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
          extensions: [new x509.SubjectAlternativeNameExtension([{ type: "email", value: "a.example.com" }])]
        });
        vi.mocked(mockCertificateBodyDAL.findOne).mockResolvedValue({
          id: "body-123",
          certId: "cert-123",
          importedCsr: STORED_CSR,
          encryptedCertificate: Buffer.from("encrypted")
        } as any);
        mockKmsKeyService.decryptWithKmsKey.mockResolvedValue(
          vi.fn().mockResolvedValue(Buffer.from(importedCertificate.rawData))
        );
        vi.mocked(extractCsrEncodedNames).mockReturnValue({ subjectAttributes: [], subjectAlternativeNames: [] });

        await reuse().catch(() => undefined);

        const [, , options] = vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mock.calls[0];
        expect(options?.encodedNames?.subjectAlternativeNames).toEqual([]);
      });

      it("refuses an AWS Certificate Manager certificate up front, since ACM can't issue from a CSR", async () => {
        setupKeylessRenewal({ caType: CaType.AWS_ACM_PUBLIC_CA, importedCsr: STORED_CSR });

        await expect(reuse()).rejects.toThrow(/can't issue a certificate from a signing request/);
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
      });

      it("renews from the CSR on the originating request without looking at the imported one", async () => {
        setupKeylessRenewal({ caType: CaType.DIGICERT, importedCsr: null, requestCsr: STORED_CSR });

        await reuse();

        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).toHaveBeenCalledWith(
          expect.objectContaining({ csr: STORED_CSR })
        );
        expect(mockCertificateBodyDAL.findOne).not.toHaveBeenCalled();
      });

      it("refuses a change to the names the stored CSR sets", async () => {
        setupKeylessRenewal({ caType: CaType.ADCS, importedCsr: STORED_CSR });

        await expect(
          reuse({ altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "admin.example.com" }] })
        ).rejects.toThrow(/renews from the signing request Infisical holds/);
        expect(mockCertificateRequestService.createCertificateRequest).not.toHaveBeenCalled();
      });

      it("accepts a new validity when reusing from the stored CSR", async () => {
        setupKeylessRenewal({ caType: CaType.DIGICERT, importedCsr: STORED_CSR });

        await reuse({ ttl: "20d" });

        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).toHaveBeenCalledWith(
          expect.objectContaining({ csr: STORED_CSR, ttl: "20d" })
        );
      });

      it("refuses when Infisical holds neither the private key nor a CSR", async () => {
        setupKeylessRenewal({ caType: CaType.DIGICERT, importedCsr: null });

        await expect(reuse()).rejects.toThrow(/holds neither its private key nor a signing request/);
      });

      it("still refuses reuse on an external CA when Infisical holds the private key", async () => {
        setupKeylessRenewal({ caType: CaType.DIGICERT, importedCsr: STORED_CSR });
        vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);

        await expect(reuse()).rejects.toThrow(/reuse a key pair only from a signing request/);
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
      });

      it("renews unchanged with only the issue permission, since resubmitting the stored CSR is not an edit", async () => {
        mockProjectPermissionService.getProjectPermission.mockResolvedValue(
          Permission.fromRules({
            rules: [
              {
                action: ProjectPermissionCertificateProfileActions.IssueCert,
                subject: ProjectPermissionSub.CertificateProfiles
              }
            ]
          })
        );
        setupKeylessRenewal({ caType: CaType.DIGICERT, importedCsr: STORED_CSR });

        await reuse();

        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).toHaveBeenCalledWith(
          expect.objectContaining({ csr: STORED_CSR })
        );
      });

      it("still requires certificate edit permission for a CSR the caller supplies", async () => {
        mockProjectPermissionService.getProjectPermission.mockResolvedValue(
          Permission.fromRules({
            rules: [
              {
                action: ProjectPermissionCertificateProfileActions.IssueCert,
                subject: ProjectPermissionSub.CertificateProfiles
              }
            ]
          })
        );
        setupKeylessRenewal({ caType: CaType.DIGICERT, importedCsr: STORED_CSR });

        await expect(
          service.renewCertificate({
            certificateId: "cert-123",
            renewalKeySource: CertificateRenewalKeySource.Csr,
            csr: STORED_CSR,
            ...mockActorContext
          })
        ).rejects.toThrow(PermissionDeniedError);
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
      });

      it("refuses a CSR whose composite signature does not verify before holding or issuing anything", async () => {
        setupKeylessRenewal({ caType: CaType.INTERNAL, importedCsr: STORED_CSR });
        vi.mocked(assertCompositeCsrSignature).mockRejectedValueOnce(new BadRequestError({ message: "bad signature" }));

        await expect(
          service.renewCertificate({
            certificateId: "cert-123",
            renewalKeySource: CertificateRenewalKeySource.Csr,
            csr: STORED_CSR,
            ...mockActorContext
          })
        ).rejects.toThrow("bad signature");
        expect(mockCertificateDAL.transaction).not.toHaveBeenCalled();
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
      });

      it("keeps the certificate's usages when the stored CSR carries none", async () => {
        setupKeylessRenewal({ caType: CaType.INTERNAL, importedCsr: STORED_CSR });

        await reuse().catch(() => undefined);

        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          mockPolicy,
          expect.objectContaining({
            keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_AGREEMENT],
            extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH]
          }),
          expect.anything()
        );
      });

      it("keeps the usages recorded on the originating request when its CSR carries none", async () => {
        setupKeylessRenewal({ caType: CaType.INTERNAL, importedCsr: null, requestCsr: STORED_CSR });
        const originating = await mockCertificateDAL.getOriginatingRequestByCertId("cert-123");
        vi.mocked(mockCertificateDAL.getOriginatingRequestByCertId).mockResolvedValue({
          ...originating,
          keyUsages: [CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.CLIENT_AUTH]
        });

        await reuse().catch(() => undefined);

        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          mockPolicy,
          expect.objectContaining({
            keyUsages: [CertKeyUsageType.KEY_ENCIPHERMENT],
            extendedKeyUsages: [CertExtendedKeyUsageType.CLIENT_AUTH]
          }),
          expect.anything()
        );
      });

      it("uses the usages a CSR carries over the certificate's", async () => {
        setupKeylessRenewal({ caType: CaType.INTERNAL, importedCsr: STORED_CSR });
        vi.mocked(extractCertificateRequestFromCSR).mockReturnValue({
          commonName: "test.example.com",
          subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "test.example.com" }],
          keyUsages: [CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.CLIENT_AUTH]
        });

        await reuse().catch(() => undefined);

        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          mockPolicy,
          expect.objectContaining({
            keyUsages: [CertKeyUsageType.KEY_ENCIPHERMENT],
            extendedKeyUsages: [CertExtendedKeyUsageType.CLIENT_AUTH]
          }),
          expect.anything()
        );
      });

      it("keeps custom extensions recorded at issuance and ignores CSR-only extensions when reusing a stored CSR on an internal CA", async () => {
        const csrOid = "1.3.6.1.4.1.99001.1";
        const issuedDefaultOid = "1.3.6.1.4.1.99001.2";
        const csrOnlyOid = "1.3.6.1.4.1.99001.3";
        setupKeylessRenewal({ caType: CaType.INTERNAL, importedCsr: null, requestCsr: STORED_CSR });
        const originating = await mockCertificateDAL.getOriginatingRequestByCertId("cert-123");
        vi.mocked(mockCertificateDAL.getOriginatingRequestByCertId).mockResolvedValue({
          ...originating,
          customExtensions: [
            { oid: csrOid, value: encodeCustomExtensionValue(csrOid, "from-csr"), critical: false },
            {
              oid: issuedDefaultOid,
              value: encodeCustomExtensionValue(issuedDefaultOid, "from-issuance"),
              critical: false
            }
          ]
        });
        vi.mocked(extractCertificateRequestFromCSR).mockReturnValue({
          commonName: "test.example.com",
          subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "test.example.com" }],
          customExtensions: [
            { oid: csrOid, value: "from-csr", critical: false },
            { oid: csrOnlyOid, value: "csr-only", critical: false }
          ]
        });

        await reuse().catch(() => undefined);

        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          mockPolicy,
          expect.objectContaining({
            customExtensions: [
              { oid: csrOid, value: "from-csr", critical: false },
              { oid: issuedDefaultOid, value: "from-issuance", critical: false }
            ]
          }),
          expect.anything()
        );
      });

      it("still validates CSR-only extensions when reusing a stored CSR on an external CA", async () => {
        const opaqueCsrOid = "1.3.6.1.4.1.99001.88";
        setupKeylessRenewal({ caType: CaType.AWS_PCA, importedCsr: null, requestCsr: STORED_CSR });
        vi.mocked(extractCertificateRequestFromCSR).mockReturnValue({
          commonName: "test.example.com",
          subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "test.example.com" }],
          customExtensions: [{ oid: opaqueCsrOid, critical: false }]
        });

        await reuse().catch(() => undefined);

        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          mockPolicy,
          expect.objectContaining({
            customExtensions: [{ oid: opaqueCsrOid, critical: false }]
          }),
          expect.anything()
        );
      });

      it.each([CertificateRenewalKeySource.Reuse, CertificateRenewalKeySource.Csr])(
        "signs with the certificate's signature algorithm, not the one the CSR was signed with (%s)",
        async (renewalKeySource) => {
          setupKeylessRenewal({ caType: CaType.INTERNAL, importedCsr: STORED_CSR });
          vi.mocked(extractAlgorithmsFromCSR).mockReturnValue({
            keyAlgorithm: "EC_prime256v1" as any,
            signatureAlgorithm: "ECDSA-SHA256" as any
          });

          await service
            .renewCertificate({
              certificateId: "cert-123",
              renewalKeySource,
              ...(renewalKeySource === CertificateRenewalKeySource.Csr && { csr: STORED_CSR }),
              ...mockActorContext
            })
            .catch(() => undefined);

          expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
            mockPolicy,
            expect.objectContaining({
              keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
              signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA256
            }),
            expect.anything()
          );
          expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(
            expect.objectContaining({ signatureAlgorithm: "RSA-SHA256" })
          );
        }
      );

      it("reports the imported CSR in the renewal preview", async () => {
        setupKeylessRenewal({ caType: CaType.DIGICERT, importedCsr: STORED_CSR });

        const preview = await service.getRenewalPreview({ certificateId: "cert-123", ...mockActorContext });

        expect(preview.hasOriginatingCsr).toBe(true);
      });
    });

    describe("DigiCert reissue", () => {
      const setupRenewal = (ca: unknown) => {
        vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockOriginalCert);
        vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(ca as any);
        vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
        vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
          isValid: true,
          errors: [],
          warnings: []
        } as any);
      };

      it("rejects a reissue for a certificate that a DigiCert CA did not issue", async () => {
        setupRenewal(mockCA);

        await expect(
          service.renewCertificate({
            certificateId: "cert-123",
            externalConfiguration: { reissue: true },
            ...mockActorContext
          })
        ).rejects.toThrow("Reissue is only available for certificates issued by these CAs: DigiCert.");
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
      });

      it("rejects a TTL on a DigiCert reissue", async () => {
        setupRenewal({
          ...mockCA,
          internalCa: undefined,
          externalCa: { id: "ext-ca-1", type: CaType.DIGICERT, configuration: {} }
        });

        await expect(
          service.renewCertificate({
            certificateId: "cert-123",
            externalConfiguration: { reissue: true },
            attributes: { ttl: "30d" },
            ...mockActorContext
          })
        ).rejects.toThrow("Remove the TTL. It can't be set on a reissue.");
        expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
      });
    });

    it("should successfully renew eligible certificate", async () => {
      // Three reads: the pre-transaction licence check, the in-transaction load, then the renewed row.
      vi.mocked(mockCertificateDAL.findById)
        .mockResolvedValueOnce(mockOriginalCert)
        .mockResolvedValueOnce(mockOriginalCert)
        .mockResolvedValueOnce({ ...mockOriginalCert, id: "cert-456", serialNumber: "789012" });
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
      vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockInternalCaService.issueCertFromCa).mockImplementation((async (dto: any) => {
        await dto.onPersisted?.({ ...mockOriginalCert, id: "cert-456", serialNumber: "789012" }, {});
        return {
          certificate: "renewed-cert",
          certificateChain: "renewed-chain",
          issuingCaCertificate: "issuing-ca",
          privateKey: "private-key",
          serialNumber: "789012",
          certificateId: "cert-456",
          commonName: "test.example.com",
          ca: mockCA
        };
      }) as any);

      const newCert = { ...mockOriginalCert, id: "cert-456", serialNumber: "789012" };
      vi.mocked(mockCertificateDAL.findOne).mockResolvedValue(newCert);
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(newCert);

      // Mock the transaction to return the expected structure
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        const mockTx = {};
        const result = await callback(mockTx);
        return result;
      });

      const result = await service.renewCertificate({
        certificateId: "cert-123",
        ...mockActorContext
      });

      expect(result).toHaveProperty("certificate", "renewed-cert");
      expect(result).toHaveProperty("certificateId", "cert-456");
      expect(mockCertificateDAL.updateById).toHaveBeenCalledWith(
        "cert-456",
        {
          profileId: "profile-123",
          renewBeforeDays: 14,
          renewedFromCertificateId: "cert-123",
          orderId: "00000000-0000-0000-0000-000000000000"
        },
        {}
      );
      expect(mockCertificateDAL.updateById).toHaveBeenCalledWith(
        "cert-123",
        {
          renewedByCertificateId: "cert-456",
          renewalError: null
        },
        {}
      );
    });

    it("passes the typed SANs when reusing a stored key, so a URI holding a comma stays one URI SAN", async () => {
      const uri = "https://a.example/x,*.example.com";
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue({ ...mockOriginalCert, altNames: uri } as any);
      vi.mocked(mockCertificateDAL.getOriginatingRequestByCertId).mockResolvedValue({
        enrollmentType: EnrollmentType.API,
        csr: null,
        exists: true,
        commonName: mockOriginalCert.commonName,
        organization: null,
        organizationalUnit: null,
        country: null,
        state: null,
        locality: null,
        domainComponents: null,
        altNames: [{ type: CertSubjectAlternativeNameType.URI, value: uri }],
        keyUsages: null,
        extendedKeyUsages: null,
        customExtensions: null,
        keyAlgorithm: null,
        signatureAlgorithm: null
      });
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
      vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      mockKmsKeyService.decryptWithKmsKey.mockResolvedValue(
        vi.fn().mockResolvedValue(Buffer.from(privateKey.export({ format: "pem", type: "pkcs8" }) as string))
      );
      vi.mocked(mockInternalCaService.signCertFromCa).mockRejectedValue(new Error("stop after signing"));
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
        callback({})
      );

      await service
        .renewCertificate({
          certificateId: "cert-123",
          renewalKeySource: CertificateRenewalKeySource.Reuse,
          ...mockActorContext
        })
        .catch(() => undefined);

      const [signInput] = vi.mocked(mockInternalCaService.signCertFromCa).mock.calls[0] as any[];
      expect(signInput.altNameEntries).toEqual([{ type: CertSubjectAlternativeNameType.URI, value: uri }]);
      expect(signInput.altNames).toBeUndefined();
    });

    it("preserves CA basicConstraints when renewing a CA certificate", async () => {
      const caCert = { ...mockOriginalCert, isCA: true, pathLength: 1 };
      vi.mocked(mockCertificateDAL.findById)
        .mockResolvedValueOnce(caCert)
        .mockResolvedValueOnce({ ...caCert, id: "cert-456", serialNumber: "789012" });
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({
        ...mockPolicy,
        basicConstraints: { isCA: "allowed", maxPathLength: 2 }
      } as any);
      vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
        isValid: true,
        errors: [],
        warnings: []
      } as any);
      vi.mocked(mockInternalCaService.issueCertFromCa).mockImplementation((async (dto: any) => {
        await dto.onPersisted?.({ ...caCert, id: "cert-456", serialNumber: "789012" }, {});
        return {
          certificate: "renewed-cert",
          certificateChain: "renewed-chain",
          issuingCaCertificate: "issuing-ca",
          privateKey: "private-key",
          serialNumber: "789012",
          certificateId: "cert-456",
          commonName: "test.example.com",
          ca: mockCA
        };
      }) as any);

      const newCert = { ...caCert, id: "cert-456", serialNumber: "789012" };
      vi.mocked(mockCertificateDAL.findOne).mockResolvedValue(newCert);
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(newCert);

      await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

      expect(mockInternalCaService.issueCertFromCa).toHaveBeenCalledWith(
        expect.objectContaining({
          basicConstraints: { isCA: true, pathLength: 2 },
          pathLength: 1
        })
      );
      expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(
        expect.objectContaining({ basicConstraints: { isCA: true, pathLength: 1 } })
      );
    });

    describe("sources the new request from the originating certificate request", () => {
      const originatingRequest = {
        enrollmentType: EnrollmentType.API,
        csr: null,
        exists: true,
        commonName: "asked-for.example.com",
        organization: "Asked Corp",
        organizationalUnit: "Asked OU",
        country: "GB",
        state: "Asked State",
        locality: "Asked City",
        domainComponents: null,
        altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "asked-for.example.com" }],
        keyUsages: ["digital_signature"],
        extendedKeyUsages: ["client_auth"],
        customExtensions: null,
        keyAlgorithm: null,
        signatureAlgorithm: null
      };

      beforeEach(() => {
        vi.mocked(mockCertificateDAL.findById).mockResolvedValue({
          ...mockOriginalCert,
          commonName: "ca-rewrote.example.com",
          subjectOrganization: "Issuer Corp",
          subjectOrganizationalUnit: "Issuer OU",
          subjectCountry: "US",
          subjectState: "Issuer State",
          subjectLocality: "Issuer City",
          altNames: "ca-added.example.com",
          keyUsages: ["digital_signature", "key_encipherment"],
          extendedKeyUsages: ["server_auth"]
        } as never);
        vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({
          id: "secret-123",
          certId: "cert-123"
        } as never);
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
        vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
        vi.mocked(mockCertificateDAL.getOriginatingRequestByCertId).mockResolvedValue(originatingRequest);
        vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
          isValid: true,
          errors: [],
          warnings: []
        } as never);
        mockIssueCertFromCaResult({
          certificate: "cert",
          certificateChain: "chain",
          issuingCaCertificate: "issuing-ca",
          privateKey: "key",
          serialNumber: "123456",
          certificateId: "renewed-cert-1"
        } as never);
        vi.mocked(mockCertificateDAL.transaction).mockImplementation(
          async (callback: (tx: never) => Promise<unknown>) => callback(undefined as never)
        );
      });

      const expectedRequest = expect.objectContaining({
        commonName: "asked-for.example.com",
        organization: "Asked Corp",
        organizationalUnit: "Asked OU",
        country: "GB",
        state: "Asked State",
        locality: "Asked City",
        keyUsages: ["digital_signature"],
        extendedKeyUsages: ["client_auth"]
      });

      it("uses it for a manual renewal", async () => {
        await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(expectedRequest);
      });

      it("records who asked for a manual renewal, and the client they asked through", async () => {
        await service.renewCertificate({
          certificateId: "cert-123",
          actor: {
            ...mockIdentityActorContext.actor,
            audit: { origin: () => ({ userAgentType: UserAgentType.TERRAFORM }) }
          } as unknown as TActorContext
        });

        expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            requestedBy: {
              actorType: ActorType.IDENTITY,
              actorId: "identity-123",
              actorName: "test-identity",
              via: CertificateChangeVia.Terraform
            }
          })
        );
      });

      it("uses it for a scheduled renewal", async () => {
        await service.renewCertificate({ certificateId: "cert-123", internal: true });

        expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(expectedRequest);
        expect(mockCertificateRequestService.createCertificateRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            requestedBy: {
              actorType: ActorType.PLATFORM,
              actorId: null,
              actorName: null,
              via: CertificateChangeVia.AutoRenewal
            }
          })
        );
      });

      it("still runs the certificate policy over what it replays", async () => {
        await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          mockPolicy,
          expect.objectContaining({ commonName: "asked-for.example.com" }),
          expect.anything()
        );
      });

      it("carries originating custom extensions without passing profile custom extension defaults", async () => {
        const carriedOid = "1.3.6.1.4.1.99001.1";
        const newDefaultOid = "1.3.6.1.4.1.99001.2";
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
          ...mockProfile,
          defaults: {
            customExtensions: [
              { oid: carriedOid, value: "original-default", critical: false },
              { oid: newDefaultOid, value: "added-later", critical: false }
            ]
          }
        } as never);
        vi.mocked(mockCertificateDAL.getOriginatingRequestByCertId).mockResolvedValue({
          ...originatingRequest,
          customExtensions: [
            {
              oid: carriedOid,
              value: encodeCustomExtensionValue(carriedOid, "original-default"),
              critical: false
            },
            {
              oid: "1.3.6.1.4.1.11129.2.4.2",
              value: "BAIAQg==",
              critical: false,
              issuerAdded: true
            }
          ]
        });

        await service.renewCertificate({ certificateId: "cert-123", ...mockActorContext });

        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          mockPolicy,
          expect.objectContaining({
            customExtensions: [{ oid: carriedOid, value: "original-default", critical: false }]
          }),
          expect.anything()
        );
      });

      it("allows clearing previously defaulted custom extensions on renewal without re-applying profile defaults", async () => {
        const carriedOid = "1.3.6.1.4.1.99001.1";
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
          ...mockProfile,
          defaults: {
            customExtensions: [{ oid: carriedOid, value: "original-default", critical: false }]
          }
        } as never);
        vi.mocked(mockCertificateDAL.getOriginatingRequestByCertId).mockResolvedValue({
          ...originatingRequest,
          customExtensions: [
            {
              oid: carriedOid,
              value: encodeCustomExtensionValue(carriedOid, "original-default"),
              critical: false
            }
          ]
        });

        await service.renewCertificate({
          certificateId: "cert-123",
          attributes: { customExtensions: [] },
          ...mockActorContext
        });

        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          mockPolicy,
          expect.objectContaining({ customExtensions: [] }),
          expect.anything()
        );
      });
    });

    // The policy only sees a CA renewal as a CA request if basicConstraints are passed to it,
    // so this covers denied policies and tightened path lengths on both renewal paths.
    it("sends the certificate's CA constraints to policy validation on renewal", async () => {
      const caCert = { ...mockOriginalCert, isCA: true, pathLength: 3 };
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(caCert);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
      vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
        isValid: false,
        errors: ["Requested path length (3) exceeds maximum allowed by policy (2)."],
        warnings: []
      } as any);

      await expect(service.renewCertificate({ certificateId: "cert-123", ...mockActorContext })).rejects.toThrow(
        "exceeds maximum allowed by policy"
      );

      expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
        mockPolicy,
        expect.objectContaining({ basicConstraints: { isCA: true, pathLength: 3 } }),
        expect.anything()
      );
      expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
    });

    it("should validate certificate against current policy during renewal", async () => {
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockOriginalCert);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
      vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
        isValid: false,
        errors: ["Subject alternative name not allowed"],
        warnings: []
      });
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);

      // Mock updateById to handle the renewal error logging
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockOriginalCert);

      // Set up transaction mock to properly handle errors
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        const mockTx = {};
        return callback(mockTx);
      });

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow(
        "Certificate request does not meet the certificate policy: Subject alternative name not allowed."
      );

      expect(mockCertificateDAL.updateById).toHaveBeenCalledWith("cert-123", {
        renewalError: "Certificate request does not meet the certificate policy: Subject alternative name not allowed."
      });
    });

    describe("names stored before they were written in punycode", () => {
      const renewStoredNames = async (altNames: string, attributes?: Record<string, unknown>) => {
        vi.mocked(mockCertificateDAL.findById).mockResolvedValue({ ...mockOriginalCert, altNames });
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
        vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
        vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
        vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
          isValid: false,
          errors: ["stop after the check"],
          warnings: []
        });
        vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);
        vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockOriginalCert);
        vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
          callback({})
        );
        return service.renewCertificate({
          certificateId: "cert-123",
          ...(attributes && { attributes }),
          ...mockActorContext
        });
      };

      it("checks and renews them in punycode", async () => {
        await expect(renewStoredNames("bücher.example")).rejects.toThrow(BadRequestError);

        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          mockPolicy,
          expect.objectContaining({
            subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "xn--bcher-kva.example" }]
          }),
          expect.anything()
        );
      });

      it("records a renewal error for a name with no ASCII form, so automatic renewal stops retrying it", async () => {
        await expect(renewStoredNames("josé@example.com")).rejects.toThrow(/needs an ASCII username/);

        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).not.toHaveBeenCalled();
        expect(mockCertificateDAL.updateById).toHaveBeenCalledWith("cert-123", {
          renewalError: expect.stringContaining("needs an ASCII username") as unknown
        });
      });

      it("renews with a replacement for a name with no ASCII form", async () => {
        const replacement = { type: CertSubjectAlternativeNameType.EMAIL, value: "jose@example.com" };
        await expect(renewStoredNames("josé@example.com", { altNames: [replacement] })).rejects.toThrow(
          "stop after the check"
        );

        expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
          mockPolicy,
          expect.objectContaining({ subjectAlternativeNames: [replacement] }),
          expect.anything()
        );
      });
    });

    it("should reject renewal if certificate has no profile and no CA", async () => {
      const certWithoutProfileAndCA = { ...mockOriginalCert, profileId: null, caId: null };
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(certWithoutProfileAndCA);

      // Set up transaction mock to properly handle errors
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        const mockTx = {};
        return callback(mockTx);
      });

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow("This certificate is not linked to a certificate profile, so it cannot be renewed");
    });

    it("records a renewal refused for a certificate with no profile as a failed renewal", async () => {
      const certWithoutProfile = { ...mockOriginalCert, profileId: null };
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(certWithoutProfile);
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
        callback({})
      );
      const auditLogInfo = {
        ipAddress: "127.0.0.1",
        userAgent: "test-agent",
        userAgentType: UserAgentType.OTHER,
        actor: {
          type: ActorType.USER as const,
          metadata: { userId: "user-123", email: "a@b.com", username: "a@b.com" }
        }
      };

      await expect(
        service.renewCertificate({ certificateId: "cert-123", ...mockActorContext, auditLogInfo })
      ).rejects.toThrow("This certificate is not linked to a certificate profile");

      expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            type: EventType.CERTIFICATE_ISSUANCE_FAILED,
            metadata: expect.objectContaining({
              operation: CertificateIssuanceOperation.RENEW,
              originalCertificateId: certWithoutProfile.id
            })
          })
        })
      );
    });

    it("refuses to renew a certificate into a name the caller may not edit", async () => {
      // A real permission, so the condition is evaluated by CASL rather than by a mock. The caller may
      // edit certificates named allowed.example.com and issue from the profile, nothing else.
      const cnScoped = Permission.fromRules({
        rules: [
          {
            action: [ProjectPermissionCertificateActions.Read, ProjectPermissionCertificateActions.Edit],
            subject: ProjectPermissionSub.Certificates,
            conditions: { commonName: "allowed.example.com" }
          },
          {
            action: ProjectPermissionCertificateProfileActions.IssueCert,
            subject: ProjectPermissionSub.CertificateProfiles
          }
        ]
      });
      mockProjectPermissionService.getProjectPermission.mockResolvedValue(cnScoped);

      const scopedCert = { ...mockOriginalCert, commonName: "allowed.example.com" };
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(scopedCert);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
      vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
        isValid: true,
        errors: [],
        warnings: []
      } as any);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({
        id: "secret-123",
        certId: "cert-123"
      } as any);
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
        callback({})
      );

      // Renaming it outside that scope must be refused even though the profile policy accepts the
      // name: the replacement inherits the original's syncs and would be pushed. The allow path is
      // covered by the other renewal tests, which run with an unconditional ability.
      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          attributes: { commonName: "out-of-scope.example.com" },
          ...mockActorContext
        })
      ).rejects.toThrow(PermissionDeniedError);
    });

    it("refuses to reuse a key pair it holds neither the key nor the signing request for", async () => {
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockOriginalCert);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue(null as any);
      vi.mocked(mockCertificateDAL.getOriginatingRequestByCertId).mockResolvedValue({
        enrollmentType: EnrollmentType.API,
        csr: null,
        exists: true,
        commonName: null,
        organization: null,
        organizationalUnit: null,
        country: null,
        state: null,
        locality: null,
        domainComponents: null,
        altNames: null,
        keyUsages: null,
        extendedKeyUsages: null,
        customExtensions: null,
        keyAlgorithm: null,
        signatureAlgorithm: null
      });

      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        const mockTx = {};
        return callback(mockTx);
      });

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          renewalKeySource: CertificateRenewalKeySource.Reuse,
          ...mockActorContext
        })
      ).rejects.toThrow("cannot be reused");
    });

    it("should reject renewal for a protocol-enrolled certificate", async () => {
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockOriginalCert);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateDAL.getOriginatingRequestByCertId).mockResolvedValue({
        enrollmentType: EnrollmentType.ACME,
        csr: null,
        exists: true,
        commonName: null,
        organization: null,
        organizationalUnit: null,
        country: null,
        state: null,
        locality: null,
        domainComponents: null,
        altNames: null,
        keyUsages: null,
        extendedKeyUsages: null,
        customExtensions: null,
        keyAlgorithm: null,
        signatureAlgorithm: null
      });
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow("Certificate is not eligible for renewal: ACME certificates cannot be renewed");
    });

    it("should reject renewal if certificate is already renewed", async () => {
      const alreadyRenewedCert = { ...mockOriginalCert, renewedByCertificateId: "cert-456" };
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(alreadyRenewedCert);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);

      // Mock updateById to handle the renewal error logging
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(alreadyRenewedCert);

      // Set up transaction mock to properly handle errors
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        const mockTx = {};
        return callback(mockTx);
      });

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow("Certificate has already been renewed");
    });

    it("should reject renewal if certificate is expired", async () => {
      const expiredCert = {
        ...mockOriginalCert,
        notAfter: new Date("2024-01-20") // Expired 6 days ago
      };
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(expiredCert);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);

      // Mock updateById to handle the renewal error logging
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(expiredCert);

      // Set up transaction mock to properly handle errors
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        const mockTx = {};
        return callback(mockTx);
      });

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow("Certificate has already expired. Issue a new certificate instead");
    });

    it("should reject renewal if certificate is revoked", async () => {
      const revokedCert = {
        ...mockOriginalCert,
        revokedAt: new Date("2024-01-15")
      };
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(revokedCert);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);

      // Mock updateById to handle the renewal error logging
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(revokedCert);

      // Set up transaction mock to properly handle errors
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        const mockTx = {};
        return callback(mockTx);
      });

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow("Certificate is revoked and cannot be renewed");
    });

    it("should reject renewal if certificate is deleted", async () => {
      const deletedCert = {
        ...mockOriginalCert,
        deletedAt: new Date("2026-10-20T14:38:27.000Z")
      };
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(deletedCert);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(deletedCert);
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
        callback({})
      );

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow("was deleted on 2026-10-20T14:38:27.000Z. It can no longer be renewed or changed");
    });

    it("should reject renewal if CA is inactive", async () => {
      const inactiveCA = { ...mockCA, status: CaStatus.DISABLED };
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockOriginalCert);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(inactiveCA);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);

      // Mock updateById to handle the renewal error logging
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockOriginalCert);

      // Set up transaction mock to properly handle errors
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        const mockTx = {};
        return callback(mockTx);
      });

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow(
        "Certificate is not eligible for renewal: The issuing certificate authority is disabled. Enable it before renewing"
      );
    });

    it("should reject renewal if new certificate would outlive CA", async () => {
      const shortLivedCA = {
        ...mockCA,
        internalCa: {
          ...mockCA.internalCa,
          notAfter: "2024-01-28T00:00:00Z"
        }
      };
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockOriginalCert);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(shortLivedCA);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);

      // Mock updateById to handle the renewal error logging
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockOriginalCert);

      // Set up transaction mock to properly handle errors
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        const mockTx = {};
        return callback(mockTx);
      });

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.renewCertificate({
          certificateId: "cert-123",
          ...mockActorContext
        })
      ).rejects.toThrow(/New certificate would expire \(.+\) after its issuing CA \(.+\)/);
    });

    it("should allow manual renewal outside window (manual renewal always bypasses window)", async () => {
      vi.setSystemTime(new Date("2024-01-15")); // 17 days before expiry, outside 7-day window

      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockOriginalCert);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
      vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockInternalCaService.issueCertFromCa).mockImplementation((async (dto: any) => {
        await dto.onPersisted?.({ ...mockOriginalCert, id: "cert-456", serialNumber: "789012" }, {});
        return {
          certificate: "renewed-cert",
          certificateChain: "renewed-chain",
          issuingCaCertificate: "issuing-ca",
          privateKey: "private-key",
          serialNumber: "789012",
          certificateId: "cert-456",
          commonName: "test.example.com",
          ca: mockCA
        };
      }) as any);

      const newCert = { ...mockOriginalCert, id: "cert-456", serialNumber: "789012" };
      vi.mocked(mockCertificateDAL.findOne).mockResolvedValue(newCert);
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(newCert);

      // Set up transaction mock to properly handle the renewal process
      vi.mocked(mockCertificateDAL.transaction).mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
        const mockTx = {};
        return callback(mockTx);
      });

      const result = await service.renewCertificate({
        certificateId: "cert-123",
        ...mockActorContext
      });

      expect(result).toHaveProperty("certificate", "renewed-cert");
    });

    it("refuses to link the renewal when the certificate is revoked while it is being issued", async () => {
      let isIssuing = false;
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockOriginalCert);
      vi.mocked(mockCertificateDAL.findByIdForUpdate).mockImplementation((async () =>
        isIssuing ? { ...mockOriginalCert, revokedAt: new Date() } : mockOriginalCert) as any);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile);
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue(mockCA);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue(mockPolicy);
      vi.mocked(mockCertificatePolicyService.validateRequestAgainstPolicy).mockReturnValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      vi.mocked(mockInternalCaService.issueCertFromCa).mockImplementation((async (dto: any) => {
        isIssuing = true;
        await dto.onPersisted?.({ ...mockOriginalCert, id: "cert-456", serialNumber: "789012" }, {});
        return { certificateId: "cert-456" };
      }) as any);

      await expect(service.renewCertificate({ certificateId: "cert-123", ...mockActorContext })).rejects.toThrow(
        /renewed or revoked while this renewal was in progress/
      );
      expect(mockCertificateDAL.updateById).not.toHaveBeenCalledWith(
        "cert-123",
        expect.objectContaining({ renewedByCertificateId: "cert-456" }),
        expect.anything()
      );
    });
  });

  describe("updateRenewalConfig", () => {
    it("should update renewal configuration successfully", async () => {
      const mockCert = {
        id: "cert-123",
        profileId: "profile-123",
        renewedByCertificateId: null,
        notBefore: new Date(),
        notAfter: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30),
        projectId: "project-123",
        status: CertStatus.ACTIVE,
        revokedAt: null,
        commonName: ""
      };

      const mockProfile = {
        id: "profile-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        projectId: "project-123"
      };

      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockCert as any);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile as any);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockCert as any);

      const result = await service.updateRenewalConfig({
        actor: mockActorContext.actor,
        certificateId: "cert-123",
        renewBeforeDays: 7
      });

      expect(result).toEqual({
        projectId: "project-123",
        renewBeforeDays: 7,
        commonName: "",
        applicationId: null,
        applicationName: null
      });

      expect(mockCertificateDAL.updateById).toHaveBeenCalledWith("cert-123", { renewBeforeDays: 7 });
    });

    describe("for a certificate Infisical holds no private key for", () => {
      const keylessCert = {
        id: "cert-123",
        profileId: "profile-123",
        renewedByCertificateId: null,
        notBefore: new Date(),
        notAfter: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30),
        projectId: "project-123",
        status: CertStatus.ACTIVE,
        revokedAt: null,
        commonName: ""
      };

      const setupKeyless = (canRenewFromCsr: boolean) => {
        vi.mocked(mockCertificateDAL.findById).mockResolvedValue(keylessCert as any);
        vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
          id: "profile-123",
          enrollmentType: EnrollmentType.API,
          issuerType: IssuerType.CA,
          projectId: "project-123"
        } as any);
        vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue(undefined as any);
        vi.mocked(mockCertificateDAL.canRenewFromCsr).mockResolvedValue(canRenewFromCsr);
        vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(keylessCert as any);
      };

      const enable = () =>
        service.updateRenewalConfig({
          ...mockActorContext,
          certificateId: "cert-123",
          renewBeforeDays: 7
        });

      it("turns on auto-renewal when it can renew from a stored CSR", async () => {
        setupKeyless(true);

        await enable();

        expect(mockCertificateDAL.updateById).toHaveBeenCalledWith("cert-123", { renewBeforeDays: 7 });
      });

      it("refuses when there is no CSR its certificate authority can renew from", async () => {
        setupKeyless(false);

        await expect(enable()).rejects.toThrow(/neither its private key nor a signing request/);
        expect(mockCertificateDAL.updateById).not.toHaveBeenCalled();
      });
    });

    it("should reject update if certificate is not from profile", async () => {
      const mockCert = {
        id: "cert-123",
        profileId: null,
        renewedByCertificateId: null,
        projectId: "project-123"
      };

      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockCert as any);

      await expect(
        service.updateRenewalConfig({
          actor: mockActorContext.actor,
          certificateId: "cert-123",
          renewBeforeDays: 7
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.updateRenewalConfig({
          actor: mockActorContext.actor,
          certificateId: "cert-123",
          renewBeforeDays: 7
        })
      ).rejects.toThrow("Certificate is not eligible for auto-renewal: certificate was not issued from a profile");
    });

    it("should reject update if certificate is already renewed", async () => {
      const mockCert = {
        id: "cert-123",
        profileId: "profile-123",
        renewedByCertificateId: "cert-456",
        projectId: "project-123",
        status: CertStatus.ACTIVE,
        revokedAt: null,
        notBefore: new Date(),
        notAfter: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30)
      };

      const mockProfile = {
        id: "profile-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        projectId: "project-123"
      };

      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockCert as any);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile as any);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);

      await expect(
        service.updateRenewalConfig({
          actor: mockActorContext.actor,
          certificateId: "cert-123",
          renewBeforeDays: 7
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.updateRenewalConfig({
          actor: mockActorContext.actor,
          certificateId: "cert-123",
          renewBeforeDays: 7
        })
      ).rejects.toThrow("Certificate is not eligible for auto-renewal: certificate has already been renewed");
    });

    it("should allow update for an API-issued certificate under a legacy ACME-labeled profile", async () => {
      const mockCert = {
        id: "cert-123",
        profileId: "profile-123",
        renewedByCertificateId: null,
        notBefore: new Date(),
        notAfter: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30),
        projectId: "project-123",
        status: CertStatus.ACTIVE,
        revokedAt: null,
        commonName: ""
      };

      const mockProfile = {
        id: "profile-123",
        enrollmentType: EnrollmentType.ACME,
        issuerType: IssuerType.CA,
        projectId: "project-123"
      };

      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockCert as any);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile as any);
      vi.mocked(mockCertificateDAL.getRequestEnrollmentTypeByCertId).mockResolvedValue(EnrollmentType.API);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockCert as any);

      const result = await service.updateRenewalConfig({
        actor: mockActorContext.actor,
        certificateId: "cert-123",
        renewBeforeDays: 7
      });

      expect(result).toEqual({
        projectId: "project-123",
        renewBeforeDays: 7,
        commonName: "",
        applicationId: null,
        applicationName: null
      });
      expect(mockCertificateDAL.updateById).toHaveBeenCalledWith("cert-123", { renewBeforeDays: 7 });
    });

    it("should reject update for a protocol-enrolled certificate regardless of key presence", async () => {
      const mockCert = {
        id: "cert-123",
        profileId: "profile-123",
        renewedByCertificateId: null,
        notBefore: new Date(),
        notAfter: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30),
        projectId: "project-123",
        status: CertStatus.ACTIVE,
        revokedAt: null
      };

      const mockProfile = {
        id: "profile-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        projectId: "project-123"
      };

      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockCert as any);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile as any);
      vi.mocked(mockCertificateDAL.getRequestEnrollmentTypeByCertId).mockResolvedValue(EnrollmentType.ACME);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);

      await expect(
        service.updateRenewalConfig({
          actor: mockActorContext.actor,
          certificateId: "cert-123",
          renewBeforeDays: 7
        })
      ).rejects.toThrow("Certificate is not eligible for auto-renewal: ACME certificates cannot be auto-renewed");
    });

    it("should reject update if renewBeforeDays >= certificate TTL", async () => {
      const mockCert = {
        id: "cert-123",
        profileId: "profile-123",
        renewedByCertificateId: null,
        notBefore: new Date(),
        notAfter: new Date(Date.now() + 1000 * 60 * 60 * 24 * 7),
        projectId: "project-123",
        status: CertStatus.ACTIVE,
        revokedAt: null
      };

      const mockProfile = {
        id: "profile-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        projectId: "project-123"
      };

      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockCert as any);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile as any);
      vi.mocked(mockCertificateSecretDAL.findOne).mockResolvedValue({ id: "secret-123", certId: "cert-123" } as any);

      await expect(
        service.updateRenewalConfig({
          actor: mockActorContext.actor,
          certificateId: "cert-123",
          renewBeforeDays: 8 // Greater than 7-day TTL
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.updateRenewalConfig({
          actor: mockActorContext.actor,
          certificateId: "cert-123",
          renewBeforeDays: 8
        })
      ).rejects.toThrow("Invalid renewal configuration: renewal threshold exceeds certificate validity period");
    });
  });

  describe("disableRenewalConfig", () => {
    it("should disable renewal configuration successfully", async () => {
      const mockCert = {
        id: "cert-123",
        profileId: "profile-123",
        projectId: "project-123",
        commonName: ""
      };

      const mockProfile = {
        id: "profile-123",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        projectId: "project-123"
      };

      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockCert as any);
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue(mockProfile as any);
      vi.mocked(mockCertificateDAL.updateById).mockResolvedValue(mockCert as any);

      const result = await service.disableRenewalConfig({
        actor: mockActorContext.actor,
        certificateId: "cert-123"
      });

      expect(result).toEqual({
        projectId: "project-123",
        commonName: "",
        applicationId: null,
        applicationName: null
      });

      expect(mockCertificateDAL.updateById).toHaveBeenCalledWith("cert-123", { renewBeforeDays: null });
    });

    it("should reject disable if certificate is not from profile", async () => {
      const mockCert = {
        id: "cert-123",
        profileId: null,
        projectId: "project-123"
      };

      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(mockCert as any);

      await expect(
        service.disableRenewalConfig({
          actor: mockActorContext.actor,
          certificateId: "cert-123"
        })
      ).rejects.toThrow(BadRequestError);

      await expect(
        service.disableRenewalConfig({
          actor: mockActorContext.actor,
          certificateId: "cert-123"
        })
      ).rejects.toThrow("Certificate is not eligible for auto-renewal: certificate was not issued from a profile");
    });
  });
  describe("certificate issuance failure audit", () => {
    const auditLogInfo = {
      ipAddress: "127.0.0.1",
      userAgent: "test-agent",
      userAgentType: UserAgentType.OTHER,
      actor: { type: ActorType.USER as const, metadata: { userId: "user-123", email: "a@b.com", username: "a@b.com" } }
    };

    const issueDto = {
      profileId: "profile-123",
      certificateRequest: { commonName: "fail.example.com", validity: { ttl: "30d" } },
      ...mockActorContext
    };

    beforeEach(() => {
      vi.mocked(mockCertificateProfileDAL.findById).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        slug: "web-servers",
        caId: "ca-123"
      } as never);
    });

    it("records the failure with the reason and the profile's details", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: "profile-123",
        projectId: "project-123",
        slug: "web-servers",
        caId: "ca-123",
        enrollmentType: EnrollmentType.API
      } as never);
      await expect(service.issueCertificateFromProfile({ ...issueDto, auditLogInfo })).rejects.toThrow(
        "This profile must be issued through an Application"
      );

      expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledTimes(1);
      expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "project-123",
          actor: auditLogInfo.actor,
          event: {
            type: EventType.CERTIFICATE_ISSUANCE_FAILED,
            metadata: {
              operation: CertificateIssuanceOperation.ISSUE,
              enrollmentType: EnrollmentType.API,
              commonName: "fail.example.com",
              certificateProfileId: "profile-123",
              profileName: "web-servers",
              caId: "ca-123",
              errorName: "BadRequest",
              error:
                "This profile must be issued through an Application. Attach it to an Application and issue from there."
            }
          }
        })
      );
    });

    it("records nothing without audit log info", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockRejectedValue(new BadRequestError({ message: "x" }));

      await expect(service.issueCertificateFromProfile(issueDto)).rejects.toThrow("x");

      expect(mockAuditLogService.createCollapsedAuditLog).not.toHaveBeenCalled();
    });

    it("leaves permission denials to the permission-denied event", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockRejectedValue(
        new ForbiddenRequestError({ message: "denied" })
      );

      await expect(service.issueCertificateFromProfile({ ...issueDto, auditLogInfo })).rejects.toThrow("denied");

      expect(mockAuditLogService.createCollapsedAuditLog).not.toHaveBeenCalled();
    });

    it("never writes into another org's audit log", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockRejectedValue(new NotFoundError({ message: "x" }));

      await expect(
        service.issueCertificateFromProfile({
          ...issueDto,
          actor: { ...mockActorContext.actor, org: { ...mockActorContext.actor.org, id: "other-org" } },
          auditLogInfo
        })
      ).rejects.toThrow("x");

      expect(mockAuditLogService.createCollapsedAuditLog).not.toHaveBeenCalled();
    });

    it("still surfaces the original error when recording fails", async () => {
      const failure = new BadRequestError({ message: "bad csr" });
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockRejectedValue(failure);
      mockAuditLogService.createCollapsedAuditLog.mockRejectedValueOnce(new Error("redis down"));

      await expect(service.issueCertificateFromProfile({ ...issueDto, auditLogInfo })).rejects.toBe(failure);
    });

    it("records a sign failure under the operation the caller passed", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockRejectedValue(new BadRequestError({ message: "x" }));

      await expect(
        service.signCertificateFromProfile({
          profileId: "profile-123",
          csr: "not a csr",
          validity: { ttl: "30d" },
          enrollmentType: EnrollmentType.EST,
          issuanceOperation: CertificateIssuanceOperation.RENEW,
          originalCertificateId: "cert-old",
          actor: mockActorContext.actor,
          auditLogInfo
        } as never)
      ).rejects.toThrow("x");

      expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            metadata: expect.objectContaining({
              operation: CertificateIssuanceOperation.RENEW,
              enrollmentType: EnrollmentType.EST,
              originalCertificateId: "cert-old"
            })
          })
        })
      );
    });

    it("records a sign failure under the name the issuer supplies, not the request's", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockRejectedValue(new BadRequestError({ message: "x" }));

      await expect(
        service.signCertificateFromProfile({
          profileId: "profile-123",
          csr: "not a csr",
          validity: { ttl: "30d" },
          enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
          issuerNameOverride: { commonName: "laptop01.corp.example.com", altNames: [] },
          actor: mockActorContext.actor,
          auditLogInfo
        } as never)
      ).rejects.toThrow("x");

      expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            metadata: expect.objectContaining({ commonName: "laptop01.corp.example.com" })
          })
        })
      );
    });

    it("records an order failure with the order's common name", async () => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockRejectedValue(new BadRequestError({ message: "x" }));

      await expect(
        service.orderCertificate({
          profileId: "profile-123",
          certificateOrder: { commonName: "order.example.com", altNames: [], validity: { ttl: "30d" } },
          actor: mockActorContext.actor,
          auditLogInfo
        } as never)
      ).rejects.toThrow("x");

      expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            metadata: expect.objectContaining({
              operation: CertificateIssuanceOperation.ORDER,
              commonName: "order.example.com"
            })
          })
        })
      );
    });

    const renewDto = {
      certificateId: "cert-123",
      ...mockActorContext,
      auditLogInfo
    };

    const storedCertificate = {
      id: "cert-123",
      projectId: "project-123",
      commonName: "renew.example.com",
      profileId: "profile-123",
      caId: "ca-123",
      applicationId: "app-123"
    };

    it("records a failed renewal against the original certificate", async () => {
      vi.mocked(mockCertificateDAL.findById).mockResolvedValue(storedCertificate as never);
      vi.mocked(mockCertificateDAL.transaction).mockRejectedValueOnce(
        new BadRequestError({ message: "CA is disabled" })
      );

      await expect(service.renewCertificate(renewDto)).rejects.toThrow("CA is disabled");

      expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            type: EventType.CERTIFICATE_ISSUANCE_FAILED,
            metadata: expect.objectContaining({
              operation: CertificateIssuanceOperation.RENEW,
              originalCertificateId: "cert-123",
              commonName: "renew.example.com",
              certificateProfileId: "profile-123",
              applicationId: "app-123"
            })
          })
        })
      );
    });
  });

  describe("requestCertificate", () => {
    const profileId = "profile-request";

    const requestHeldForApproval = async (
      externalCaType: CaType | undefined,
      request: { csr?: string; attributes?: { commonName: string; ttl: string } }
    ) => {
      vi.mocked(mockCertificateProfileDAL.findByIdWithConfigs).mockResolvedValue({
        id: profileId,
        projectId: "project-123",
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        slug: "web-servers",
        enrollmentType: EnrollmentType.API,
        apiConfigId: "api-config-123",
        defaults: { ttlDays: 7 }
      } as any);
      mockGetProfileById.mockResolvedValue({ id: profileId, caId: "ca-123" });
      vi.mocked(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).mockResolvedValue({
        id: "ca-123",
        projectId: "project-123",
        status: CaStatus.ACTIVE,
        externalCa: externalCaType && { id: "ext-ca-1", type: externalCaType },
        internalCa: externalCaType
          ? undefined
          : { id: "internal-ca-123", type: "ROOT", keyAlgorithm: "RSA_2048", activeCaCertId: "cert-123" }
      } as any);
      vi.mocked(mockCertificatePolicyService.getPolicyById).mockResolvedValue({
        id: "policy-123",
        projectId: "project-123"
      } as any);
      vi.mocked(mockCertificatePolicyService.validateCertificateRequest).mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: []
      });
      mockApprovalPolicyService.matchPolicy.mockResolvedValue({
        id: "approval-policy-1",
        isActive: true,
        bypassForMachineIdentities: false,
        maxRequestTtl: null
      });
      mockCertificateRequestDAL.transaction.mockImplementation(async (callback: (tx: any) => Promise<unknown>) =>
        callback({})
      );

      return service.requestCertificate({ profileId, ...request, ...mockActorContext });
    };

    it.each([
      {
        flow: "signs a CSR on an internal CA",
        externalCaType: undefined,
        request: { csr: "-----BEGIN CERTIFICATE REQUEST-----\nMIIC..." },
        eventType: EventType.SIGN_CERTIFICATE_FROM_PROFILE
      },
      {
        flow: "issues from attributes on an internal CA",
        externalCaType: undefined,
        request: { attributes: { commonName: "app.example.com", ttl: "30d" } },
        eventType: EventType.ISSUE_CERTIFICATE_FROM_PROFILE
      },
      {
        flow: "orders from an external CA",
        externalCaType: CaType.ADCS,
        request: { attributes: { commonName: "app.example.com", ttl: "30d" } },
        eventType: EventType.ORDER_CERTIFICATE_FROM_PROFILE
      }
    ])("returns the pending request and issues nothing when it $flow under an approval policy", async (testCase) => {
      const result = await requestHeldForApproval(testCase.externalCaType, testCase.request);

      expect(result.status).toBe(CertificateRequestStatus.PENDING_APPROVAL);
      expect(result.certificateRequestId).toBeTruthy();
      expect(result.certificate).toBeUndefined();
      expect(result.auditEvent.type).toBe(testCase.eventType);
      expect(mockInternalCaService.signCertFromCa).not.toHaveBeenCalled();
      expect(mockInternalCaService.issueCertFromCa).not.toHaveBeenCalled();
      expect(mockCertificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
    });
  });
});
