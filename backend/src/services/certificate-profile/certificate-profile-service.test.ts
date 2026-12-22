/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TApplicationPermissionService } from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import type { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, ConflictError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";

import type { TCertificateAuthorityDALFactory } from "../certificate-authority/certificate-authority-dal";
import { CaType } from "../certificate-authority/certificate-authority-enums";
import type { TExternalCertificateAuthorityDALFactory } from "../certificate-authority/external-certificate-authority-dal";
import { CertSubjectAlternativeNameType, CertSubjectAttributeType } from "../certificate-common/certificate-constants";
import type { TCertificatePolicyDALFactory } from "../certificate-policy/certificate-policy-dal";
import { describeTtlExceedsMax, RequestReference } from "../certificate-policy/certificate-policy-fns";
import type { TCertificateBodyDALFactory } from "../certificate/certificate-body-dal";
import type { TCertificateSecretDALFactory } from "../certificate/certificate-secret-dal";
import { CertKeyAlgorithm, CertSignatureAlgorithm, CertStatus } from "../certificate/certificate-types";
import { TAcmeEnrollmentConfigDALFactory } from "../enrollment-config/acme-enrollment-config-dal";
import type { TApiEnrollmentConfigDALFactory } from "../enrollment-config/api-enrollment-config-dal";
import type { TEstEnrollmentConfigDALFactory } from "../enrollment-config/est-enrollment-config-dal";
import type { TScepEnrollmentConfigDALFactory } from "../enrollment-config/scep-enrollment-config-dal";
import type { TCertificateProfileDALFactory } from "./certificate-profile-dal";
import { enrollmentTypeMismatchError, profileDefaultsViolationError } from "./certificate-profile-errors";
import { certificateProfileServiceFactory, TCertificateProfileServiceFactory } from "./certificate-profile-service";
import {
  EnrollmentType,
  IssuerType,
  TCertificateProfile,
  TCertificateProfileWithConfigs
} from "./certificate-profile-types";

vi.mock("@app/lib/crypto/cryptography", () => ({
  crypto: {
    hashing: () => ({
      createHash: vi.fn().mockResolvedValue("mocked-hash")
    }),
    generateRandomPassword: vi.fn().mockReturnValue("mocked-password"),
    isFipsModeEnabled: vi.fn().mockReturnValue(false)
  }
}));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({
    SALT_ROUNDS: 12
  })
}));

describe("CertificateProfileService", () => {
  let service: TCertificateProfileServiceFactory;

  const mockCertificateProfileDAL = {
    create: vi.fn(),
    findById: vi.fn(),
    findByIdForUpdate: vi.fn(),
    findByIdWithOwnerOrgId: vi.fn(),
    updateById: vi.fn(),
    deleteById: vi.fn(),
    findBySlugAndProjectId: vi.fn(),
    findByProjectId: vi.fn(),
    countByProjectId: vi.fn(),
    findByNameAndProjectId: vi.fn(),
    findByIdWithConfigs: vi.fn(),
    getCertificatesByProfile: vi.fn(),
    isProfileInUse: vi.fn(),
    transaction: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  } as unknown as TCertificateProfileDALFactory;

  const mockCertificatePolicyDAL = {
    findById: vi.fn(),
    lockById: vi.fn(),
    create: vi.fn(),
    updateById: vi.fn(),
    deleteById: vi.fn(),
    findByProjectId: vi.fn(),
    countByProjectId: vi.fn(),
    isTemplateInUse: vi.fn(),
    findByNameAndProjectId: vi.fn(),
    transaction: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  } as unknown as TCertificatePolicyDALFactory;

  const mockActor = {
    actor: {
      principal: { type: ActorType.USER, id: "user-123", authMethod: AuthMethod.EMAIL },
      org: { id: "org-123" }
    } as unknown as TActorContext
  };
  const inActorOrg = <T extends object>(profile: T) => ({ ...profile, ownerOrgId: mockActor.actor.org.id });

  const sampleProfile: TCertificateProfile = {
    id: "profile-123",
    projectId: "project-123",
    description: "Test certificate profile",
    slug: "test-profile",
    enrollmentType: EnrollmentType.API,
    issuerType: IssuerType.CA,
    caId: "ca-123",
    certificatePolicyId: "policy-123",
    apiConfigId: "api-config-123",
    estConfigId: null,
    externalConfigs: null,
    defaults: null,
    createdAt: new Date(),
    updatedAt: new Date()
  };

  const sampleProfileWithConfigs: TCertificateProfileWithConfigs = {
    ...sampleProfile,
    project: {
      id: "project-123",
      orgId: "org-123"
    },
    certificateAuthority: {
      id: "ca-123",
      projectId: "project-123",
      status: "active",
      name: "Test CA"
    },
    certificatePolicy: {
      id: "policy-123",
      projectId: "project-123",
      name: "Test Policy",
      description: "Test policy"
    },
    apiConfig: {
      id: "api-config-123",
      autoRenew: true,
      renewBeforeDays: 30
    }
  };

  const samplePolicy = {
    id: "policy-123",
    projectId: "project-123",
    name: "Test Policy"
  };

  const commonNameDefaultSans = {
    subjectAltNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: RequestReference.CommonName }]
  };

  const mockApiEnrollmentConfigDAL = {
    create: vi.fn().mockResolvedValue({ id: "api-config-123" }),
    findById: vi.fn(),
    updateById: vi.fn(),
    findProfilesForAutoRenewal: vi.fn(),
    transaction: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  } as unknown as TApiEnrollmentConfigDALFactory;

  const mockEstEnrollmentConfigDAL = {
    create: vi.fn().mockResolvedValue({ id: "est-config-123" }),
    findById: vi.fn(),
    updateById: vi.fn(),
    transaction: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  } as unknown as TEstEnrollmentConfigDALFactory;

  const mockAcmeEnrollmentConfigDAL = {
    create: vi.fn().mockResolvedValue({ id: "acme-config-123" }),
    findById: vi.fn(),
    updateById: vi.fn(),
    transaction: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  } as unknown as TAcmeEnrollmentConfigDALFactory;

  const mockScepEnrollmentConfigDAL = {
    create: vi.fn().mockResolvedValue({ id: "scep-config-123" }),
    findById: vi.fn(),
    updateById: vi.fn(),
    transaction: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  } as unknown as TScepEnrollmentConfigDALFactory;

  const allowAll = Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] });
  const getProjectPermissionMock = vi.fn().mockResolvedValue(allowAll);
  const mockProjectPermissionService = {
    getProjectPermission: getProjectPermissionMock
  } as unknown as TProjectPermissionService;
  const mockApplicationPermissionService = {
    getApplicationPermission: vi.fn().mockResolvedValue(allowAll)
  } as unknown as TApplicationPermissionService;

  const mockKmsService = {
    getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-key-123"),
    encryptWithKmsKey: vi
      .fn()
      .mockResolvedValue(() => Promise.resolve({ cipherTextBlob: Buffer.from("encrypted-data") })),
    decryptWithKmsKey: vi.fn().mockResolvedValue(() => Promise.resolve(Buffer.from("decrypted-ca-chain"))),
    generateKmsKey: vi.fn()
  } as unknown as TKmsDataKeyService & TKmsKeyService;

  const mockCertificateBodyDAL = {
    create: vi.fn(),
    findById: vi.fn(),
    updateById: vi.fn(),
    deleteById: vi.fn(),
    transaction: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  } as unknown as TCertificateBodyDALFactory;

  const mockCertificateSecretDAL = {
    create: vi.fn(),
    findById: vi.fn(),
    updateById: vi.fn(),
    deleteById: vi.fn(),
    transaction: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  } as unknown as TCertificateSecretDALFactory;

  const mockPkiApplicationProfileDAL = {
    find: vi.fn(),
    findOneByApplicationAndProfile: vi.fn(),
    findByApplicationId: vi.fn(),
    findAllByProfileId: vi.fn(),
    primaryNode: vi.fn()
  };

  const mockCertificateAuthorityDAL = {
    create: vi.fn(),
    findById: vi.fn(),
    findByIdWithAssociatedCa: vi.fn(),
    updateById: vi.fn(),
    deleteById: vi.fn(),
    transaction: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  } as unknown as TCertificateAuthorityDALFactory;

  const mockExternalCertificateAuthorityDAL = {
    findById: vi.fn(),
    findOne: vi.fn()
  } as unknown as Pick<TExternalCertificateAuthorityDALFactory, "findById" | "findOne">;

  const mockResourceMetadataDAL = {
    find: vi.fn().mockResolvedValue([])
  };

  const mockCertificatePolicyService = {
    validateRequestAgainstPolicy: vi.fn().mockReturnValue({ isValid: true, errors: [], warnings: [] })
  };

  const mockPkiResourcePermissionService = {
    getResourcePermission: vi.fn(),
    getEditableResourceIds: vi.fn(),
    getMyResourceRoles: vi.fn()
  };

  beforeEach(() => {
    mockPkiResourcePermissionService.getResourcePermission.mockResolvedValue(allowAll);
    mockPkiResourcePermissionService.getEditableResourceIds.mockResolvedValue(new Set());
    mockPkiResourcePermissionService.getMyResourceRoles.mockResolvedValue({
      isProjectAdmin: true,
      rolesByResourceId: {}
    });

    // Mock the transaction method to execute the callback and return the result
    (mockCertificateProfileDAL.transaction as any).mockImplementation(async (fn: any) => {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return, @typescript-eslint/return-await
      return await fn();
    });

    (mockCertificateAuthorityDAL.findById as any).mockResolvedValue({
      id: "ca-123",
      projectId: "project-123"
    });

    mockPkiApplicationProfileDAL.findAllByProfileId.mockResolvedValue([]);

    service = certificateProfileServiceFactory({
      certificateProfileDAL: mockCertificateProfileDAL,
      certificatePolicyDAL: mockCertificatePolicyDAL,
      certificatePolicyService: mockCertificatePolicyService,
      apiEnrollmentConfigDAL: mockApiEnrollmentConfigDAL,
      estEnrollmentConfigDAL: mockEstEnrollmentConfigDAL,
      acmeEnrollmentConfigDAL: mockAcmeEnrollmentConfigDAL,
      scepEnrollmentConfigDAL: mockScepEnrollmentConfigDAL,
      scepDynamicChallengeDAL: { deleteByConfigId: vi.fn() },
      certificateBodyDAL: mockCertificateBodyDAL,
      certificateSecretDAL: mockCertificateSecretDAL,
      certificateAuthorityDAL: mockCertificateAuthorityDAL,
      certificateAuthoritySecretDAL: { findOne: vi.fn() } as never,
      certificateAuthorityCertDAL: { find: vi.fn() } as never,
      caKeySourceService: {} as never,
      externalCertificateAuthorityDAL: mockExternalCertificateAuthorityDAL,
      projectPermissionService: mockProjectPermissionService,
      applicationPermissionService: mockApplicationPermissionService,
      pkiResourcePermissionService: mockPkiResourcePermissionService,
      pkiResourceAccessService: {
        grantCreatorFullAccess: vi.fn(),
        deleteAllResourceGrants: vi.fn()
      },
      kmsDataKeyService: mockKmsService,
      kmsKeyService: mockKmsService,
      resourceMetadataDAL: mockResourceMetadataDAL,
      pkiApplicationProfileDAL: mockPkiApplicationProfileDAL,
      licenseService: { getPlan: vi.fn() },
      approvalPolicyDAL: { findCertificatePoliciesForUpdate: vi.fn().mockResolvedValue([]), updateById: vi.fn() }
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("createProfile", () => {
    const validProfileData = {
      slug: "new-profile",
      description: "New test profile",
      enrollmentType: EnrollmentType.API,
      issuerType: IssuerType.CA,
      caId: "ca-123",
      certificatePolicyId: "policy-123",
      apiConfig: {
        autoRenew: true,
        renewBeforeDays: 30
      }
    };

    beforeEach(() => {
      (mockCertificatePolicyDAL.findById as any).mockResolvedValue(samplePolicy);
      (mockCertificateProfileDAL.findByNameAndProjectId as any).mockResolvedValue(null);
      (mockCertificateProfileDAL.findBySlugAndProjectId as any).mockResolvedValue(null);
      (mockCertificateProfileDAL.create as any).mockResolvedValue({
        ...sampleProfile,
        enrollmentType: EnrollmentType.API // Ensure enrollmentType is explicitly included
      });
    });

    it.each([
      [true, true],
      [false, false]
    ])("adds the ttlDays advice from the policy check's ttlExceedsMax flag (%s)", async (ttlExceedsMax, hasAdvice) => {
      (mockCertificateAuthorityDAL.findByIdWithAssociatedCa as any).mockResolvedValue({
        id: "ca-123",
        externalCa: null
      });
      mockCertificatePolicyService.validateRequestAgainstPolicy.mockReturnValueOnce({
        isValid: false,
        errors: [describeTtlExceedsMax("60d", "'30d'", "30d")],
        warnings: [],
        ttlExceedsMax
      });

      const created = service.createProfile({
        ...mockActor,
        projectId: "project-123",
        data: { ...validProfileData, defaults: { ttlDays: 60 } } as never
      });

      await expect(created).rejects.toThrow("The profile defaults do not meet the certificate policy");
      await expect(created).rejects.toThrow(
        hasAdvice ? /set defaults\.ttlDays to a whole number of days/ : /change the matching default instead\.$/
      );
    });

    it("rejects non-API enrollment types when the profile targets a ZeroSSL external CA", async () => {
      (mockCertificateAuthorityDAL.findByIdWithAssociatedCa as any).mockResolvedValue({
        id: "ca-123",
        externalCa: { type: CaType.ZEROSSL }
      });
      (mockExternalCertificateAuthorityDAL.findOne as any).mockResolvedValueOnce({ type: CaType.ZEROSSL });

      await expect(
        service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: {
            ...validProfileData,
            enrollmentType: EnrollmentType.ACME,
            apiConfig: undefined,
            acmeConfig: { skipDnsOwnershipVerification: false }
          } as never
        })
      ).rejects.toThrow(
        new ForbiddenRequestError({
          message:
            "ZeroSSL certificate authorities only support API enrollment, but the profile uses 'acme' enrollment. Use API enrollment."
        })
      );
    });

    describe("custom extension declarations", () => {
      const SID_OID = "1.3.6.1.4.1.311.25.2";
      const CUSTOM_OID = "1.3.6.1.4.1.99999.7.1";

      const createWithExtensions = (customExtensions: unknown) =>
        service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: { ...validProfileData, defaults: { customExtensions } } as never
        });

      beforeEach(() => {
        (mockCertificateAuthorityDAL.findByIdWithAssociatedCa as any).mockResolvedValue({
          id: "ca-123",
          externalCa: null
        });
      });

      it("accepts a declaration the policy permits", async () => {
        (mockCertificatePolicyDAL.findById as any).mockResolvedValue({
          ...samplePolicy,
          customExtensions: [{ oid: SID_OID, allowed: ["*"] }]
        });

        await expect(createWithExtensions([{ oid: SID_OID, value: "S-1-5-21-1-2-3-1103" }])).resolves.toBeDefined();
      });

      it("rejects a reserved OID", async () => {
        await expect(createWithExtensions([{ oid: "2.5.29.17" }])).rejects.toThrow(
          "standard X.509 extension that Infisical manages"
        );
      });

      it("rejects duplicate OIDs", async () => {
        await expect(createWithExtensions([{ oid: CUSTOM_OID }, { oid: CUSTOM_OID }])).rejects.toThrow(
          "Duplicate custom extension"
        );
      });

      it("rejects more declarations than a profile may hold", async () => {
        const tooMany = Array.from({ length: 11 }, (_, i) => ({ oid: `1.3.6.1.4.1.99999.7.${i + 1}` }));

        await expect(createWithExtensions(tooMany)).rejects.toThrow("cannot declare more than");
      });

      it("rejects an OID the policy does not mention", async () => {
        (mockCertificatePolicyDAL.findById as any).mockResolvedValue({
          ...samplePolicy,
          customExtensions: [{ oid: SID_OID, allowed: ["*"] }]
        });

        await expect(createWithExtensions([{ oid: CUSTOM_OID }])).rejects.toThrow("is not allowed by this policy");
      });

      it("rejects a declared value the policy forbids", async () => {
        (mockCertificatePolicyDAL.findById as any).mockResolvedValue({
          ...samplePolicy,
          customExtensions: [{ oid: SID_OID, allowed: ["S-1-5-21-1-2-3-*"] }]
        });

        await expect(createWithExtensions([{ oid: SID_OID, value: "S-1-5-21-9-9-9-1103" }])).rejects.toThrow(
          "is not allowed by this policy"
        );
      });

      it("rejects a certificate authority that cannot carry custom extensions", async () => {
        (mockCertificateAuthorityDAL.findByIdWithAssociatedCa as any).mockResolvedValue({
          id: "ca-123",
          externalCa: { type: CaType.DIGICERT }
        });
        (mockCertificatePolicyDAL.findById as any).mockResolvedValue({
          ...samplePolicy,
          customExtensions: [{ oid: SID_OID, allowed: ["*"] }]
        });

        await expect(createWithExtensions([{ oid: SID_OID, value: "S-1-5-21-1-2-3-1103" }])).rejects.toThrow(
          "cannot carry custom extensions"
        );
      });

      it("rejects setting criticality on a preset OID", async () => {
        (mockCertificatePolicyDAL.findById as any).mockResolvedValue({
          ...samplePolicy,
          customExtensions: [{ oid: SID_OID, allowed: ["*"] }]
        });

        await expect(
          createWithExtensions([{ oid: SID_OID, value: "S-1-5-21-1-2-3-1103", critical: true }])
        ).rejects.toThrow("always emitted as non-critical");
      });

      it("rejects setting criticality on a preset OID that leaves its value to requests", async () => {
        (mockCertificatePolicyDAL.findById as any).mockResolvedValue({
          ...samplePolicy,
          customExtensions: [{ oid: SID_OID, allowed: ["*"] }]
        });

        await expect(createWithExtensions([{ oid: SID_OID, critical: true }])).rejects.toThrow(
          "always emitted as non-critical"
        );
      });
    });

    describe("with a composite key algorithm default or a composite certificate authority", () => {
      const caWithKey = (keyAlgorithm: CertKeyAlgorithm) => {
        (mockCertificateAuthorityDAL.findByIdWithAssociatedCa as any).mockResolvedValue({
          id: "ca-123",
          name: "issuing-ca",
          externalCa: null,
          internalCa: { keyAlgorithm }
        });
      };
      const createWithDefaults = (data: object) =>
        service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: { ...validProfileData, ...data } as never
        });

      it("refuses a composite default key algorithm on a profile whose CA is not composite", async () => {
        caWithKey(CertKeyAlgorithm.ECDSA_P384);

        await expect(
          createWithDefaults({ defaults: { keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512 } })
        ).rejects.toThrow(/composite/);
        expect(mockCertificateProfileDAL.create).not.toHaveBeenCalled();
      });

      it("refuses a composite default key with a Key Encipherment default usage", async () => {
        caWithKey(CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512);

        await expect(
          createWithDefaults({
            defaults: { keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512, keyUsages: ["key_encipherment"] }
          })
        ).rejects.toThrow(
          /Key usages key_encipherment aren't valid for a \S+ key, because post-quantum and composite keys can only sign\. Request an RSA key, or remove those key usages\./
        );
        expect(mockCertificateProfileDAL.create).not.toHaveBeenCalled();
      });

      it("refuses a composite default key when the policy requires Key Encipherment", async () => {
        caWithKey(CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512);
        const policy = await mockCertificatePolicyDAL.findById("policy-123");
        (mockCertificatePolicyDAL.findById as any).mockResolvedValueOnce({
          ...policy,
          keyUsages: { required: ["key_encipherment"] }
        });

        await expect(
          createWithDefaults({ defaults: { keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512 } })
        ).rejects.toThrow(
          /Key usages key_encipherment aren't valid for a \S+ key, because post-quantum and composite keys can only sign\. Request an RSA key, or remove those key usages\./
        );
        expect(mockCertificateProfileDAL.create).not.toHaveBeenCalled();
      });

      it("saves a Key Encipherment default with no default key on a PQC CA, since requests can bring their own key", async () => {
        caWithKey(CertKeyAlgorithm.ML_DSA_65);

        await createWithDefaults({ defaults: { keyUsages: ["key_encipherment"] } });
        expect(mockCertificateProfileDAL.create).toHaveBeenCalled();
      });

      it("refuses SCEP enrollment on a composite CA", async () => {
        caWithKey(CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512);

        await expect(createWithDefaults({ enrollmentType: EnrollmentType.SCEP })).rejects.toThrow(/composite/);
        expect(mockCertificateProfileDAL.create).not.toHaveBeenCalled();
      });

      it("saves a self-signed composite default signature with no default key algorithm", async () => {
        await createWithDefaults({
          issuerType: IssuerType.SELF_SIGNED,
          caId: undefined,
          defaults: { signatureAlgorithm: CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512 }
        });
        expect(mockCertificateProfileDAL.create).toHaveBeenCalled();
      });

      it("checks the key a self-signed post-quantum default signature implies against the policy", async () => {
        mockCertificatePolicyService.validateRequestAgainstPolicy.mockImplementationOnce(
          (_policy: unknown, request: { keyAlgorithm?: string }) => ({
            isValid: request.keyAlgorithm !== CertKeyAlgorithm.ML_DSA_65,
            errors: ["Key algorithm 'ML-DSA-65' is not allowed by the policy"],
            warnings: []
          })
        );

        await expect(
          createWithDefaults({
            issuerType: IssuerType.SELF_SIGNED,
            caId: undefined,
            defaults: { signatureAlgorithm: CertSignatureAlgorithm.ML_DSA_65 }
          })
        ).rejects.toThrow(/ML-DSA-65/);
        expect(mockCertificateProfileDAL.create).not.toHaveBeenCalled();
      });

      it("refuses a self-signed ML-DSA default signature with no default key but Key Encipherment", async () => {
        await expect(
          createWithDefaults({
            issuerType: IssuerType.SELF_SIGNED,
            caId: undefined,
            defaults: { signatureAlgorithm: CertSignatureAlgorithm.ML_DSA_65, keyUsages: ["key_encipherment"] }
          })
        ).rejects.toThrow(/can only sign/);
        expect(mockCertificateProfileDAL.create).not.toHaveBeenCalled();
      });

      it("saves a self-signed profile with no default signature or key algorithm", async () => {
        await createWithDefaults({ issuerType: IssuerType.SELF_SIGNED, caId: undefined, defaults: {} });
        expect(mockCertificateProfileDAL.create).toHaveBeenCalled();
      });

      it("saves a self-signed composite default signature with its matching default key algorithm", async () => {
        await createWithDefaults({
          issuerType: IssuerType.SELF_SIGNED,
          caId: undefined,
          defaults: {
            signatureAlgorithm: CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512,
            keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512
          }
        });
        expect(mockCertificateProfileDAL.create).toHaveBeenCalled();
      });

      it("refuses an Ed25519 composite default key in FIPS mode, with or without a CA", async () => {
        vi.mocked(crypto.isFipsModeEnabled).mockReturnValue(true);
        caWithKey(CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512);
        const defaults = { keyAlgorithm: CertKeyAlgorithm.MLDSA65_ED25519_SHA512 };

        try {
          await expect(createWithDefaults({ defaults })).rejects.toThrow(/FIPS mode/);
          await expect(
            createWithDefaults({ issuerType: IssuerType.SELF_SIGNED, caId: undefined, defaults })
          ).rejects.toThrow(/FIPS mode/);
          expect(mockCertificateProfileDAL.create).not.toHaveBeenCalled();
        } finally {
          vi.mocked(crypto.isFipsModeEnabled).mockReturnValue(false);
        }
      });
    });

    it("checks the default SANs against the policy, resolving one that copies the common name", async () => {
      mockCertificatePolicyService.validateRequestAgainstPolicy.mockReturnValueOnce({
        isValid: false,
        errors: ["wildcard refused"],
        warnings: []
      });

      await expect(
        service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: {
            ...validProfileData,
            defaults: {
              commonName: "api.example.com",
              subjectAltNames: [
                { type: CertSubjectAlternativeNameType.DNS_NAME, value: "*.example.com" },
                ...commonNameDefaultSans.subjectAltNames
              ]
            }
          }
        })
      ).rejects.toThrow("wildcard refused");
      expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
        samplePolicy,
        expect.objectContaining({
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.DNS_NAME, value: "*.example.com" },
            { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" }
          ]
        }),
        { skipRequired: true }
      );
    });

    it("checks internationalized default names in the punycode form issuance checks", async () => {
      mockCertificatePolicyService.validateRequestAgainstPolicy.mockReturnValueOnce({
        isValid: false,
        errors: ["stop after the check"],
        warnings: []
      });

      await expect(
        service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: {
            ...validProfileData,
            defaults: {
              domainComponents: ["bücher", "example"],
              subjectAltNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "bücher.example" }]
            }
          }
        })
      ).rejects.toThrow("stop after the check");
      expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
        samplePolicy,
        expect.objectContaining({
          domainComponents: ["xn--bcher-kva", "example"],
          subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "xn--bcher-kva.example" }]
        }),
        { skipRequired: true }
      );
    });

    it("refuses a default SAN copying the common name when the policy allows no common name or no SAN of that type", async () => {
      const createUnderPolicy = (policy: object) => {
        (mockCertificatePolicyDAL.findById as any).mockResolvedValue({ ...samplePolicy, ...policy });
        return service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: { ...validProfileData, defaults: commonNameDefaultSans } as never
        });
      };

      await expect(
        createUnderPolicy({ subject: [{ type: CertSubjectAttributeType.ORGANIZATION, allowed: ["Example"] }] })
      ).rejects.toThrow(BadRequestError);
      await expect(
        createUnderPolicy({ sans: [{ type: CertSubjectAlternativeNameType.EMAIL, allowed: ["*"] }] })
      ).rejects.toThrow(BadRequestError);
      await expect(
        createUnderPolicy({
          sans: [
            { type: CertSubjectAlternativeNameType.DNS_NAME, allowed: ["*"], denied: [RequestReference.CommonName] }
          ]
        })
      ).rejects.toThrow("denies a SAN equal to the common name");
      await expect(
        createUnderPolicy({
          subject: [{ type: CertSubjectAttributeType.COMMON_NAME, allowed: ["*"] }],
          sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, allowed: ["*"] }]
        })
      ).resolves.toBeDefined();
    });

    it("explains a refused 'Same as common name' default SAN before checking the resolved SANs", async () => {
      (mockCertificatePolicyDAL.findById as any).mockResolvedValue({
        ...samplePolicy,
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["*"] }]
      });

      await expect(
        service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: { ...validProfileData, defaults: { commonName: "api.example.com", ...commonNameDefaultSans } } as never
        })
      ).rejects.toThrow("does not allow that SAN type");
      expect(mockCertificatePolicyService.validateRequestAgainstPolicy).not.toHaveBeenCalled();
    });

    it("should create profile successfully", async () => {
      const result = await service.createProfile({
        ...mockActor,
        projectId: "project-123",
        data: validProfileData
      });

      expect(result).toEqual(sampleProfile);
      expect(mockCertificatePolicyDAL.findById).toHaveBeenCalledWith("policy-123");
      expect(mockCertificateProfileDAL.findBySlugAndProjectId).toHaveBeenCalledWith("new-profile", "project-123");
      expect(mockCertificateProfileDAL.create).toHaveBeenCalledWith(
        {
          slug: "new-profile",
          description: "New test profile",
          enrollmentType: EnrollmentType.API,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          apiConfigId: "api-config-123",
          estConfigId: null,
          acmeConfigId: null,
          scepConfigId: null,
          projectId: "project-123"
        },
        undefined
      );
    });

    it("should throw NotFoundError when certificate template not found", async () => {
      (mockCertificatePolicyDAL.findById as any).mockResolvedValue(null);

      await expect(
        service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: validProfileData
        })
      ).rejects.toThrow(NotFoundError);
    });

    it("should answer a policy in another scope with the same NotFoundError as a missing one", async () => {
      (mockCertificatePolicyDAL.findById as any).mockResolvedValue({
        ...samplePolicy,
        projectId: "different-project"
      });

      await expect(
        service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: validProfileData
        })
      ).rejects.toThrow(
        new NotFoundError({
          message:
            "Certificate policy with ID 'policy-123' not found. List your organization's certificate policies with GET /api/v1/cert-manager/certificate-policies to find the right ID."
        })
      );
    });

    it("should throw ConflictError when profile slug already exists", async () => {
      (mockCertificateProfileDAL.findBySlugAndProjectId as any).mockResolvedValue(sampleProfile);

      await expect(
        service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: validProfileData
        })
      ).rejects.toThrow(ConflictError);
    });

    it("should create profile with EST enrollment type but no EST config (config attached to Application junction)", async () => {
      const data = {
        ...validProfileData,
        enrollmentType: EnrollmentType.EST,
        estConfigId: null
      };

      const result = await service.createProfile({
        ...mockActor,
        projectId: "project-123",
        data
      });

      expect(result).toBeDefined();
    });

    it("should create profile with API enrollment type but no API config (config attached to Application junction)", async () => {
      const data = {
        slug: "invalid-profile",
        description: "Invalid test profile",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123"
      };

      const result = await service.createProfile({
        ...mockActor,
        projectId: "project-123",
        data
      });

      expect(result).toBeDefined();
    });

    it("should create profile with API enrollment", async () => {
      const apiProfileData = {
        slug: "api-profile",
        description: "Profile with API enrollment",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        caId: "ca-123",
        certificatePolicyId: "policy-123",
        apiConfig: {
          autoRenew: true,
          renewBeforeDays: 30
        }
      };

      const result = await service.createProfile({
        ...mockActor,
        projectId: "project-123",
        data: apiProfileData
      });

      expect(result).toEqual(sampleProfile);
      expect(mockCertificatePolicyDAL.findById).toHaveBeenCalledWith("policy-123");
    });
  });

  describe("updateProfile", () => {
    describe("by a profile Operator whose Product role can't issue certificates", () => {
      const withoutIssueCert = Permission.fromRules({
        rules: [
          {
            action: [ProjectPermissionCertificateProfileActions.Read, ProjectPermissionCertificateProfileActions.Edit],
            subject: ProjectPermissionSub.CertificateProfiles
          }
        ]
      });

      beforeEach(() => {
        (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(inActorOrg(sampleProfile));
        (mockCertificateProfileDAL.updateById as any).mockResolvedValue(sampleProfile);
        getProjectPermissionMock.mockResolvedValue(withoutIssueCert);
      });

      afterEach(() => {
        getProjectPermissionMock.mockResolvedValue(allowAll);
      });

      it.each([
        { field: "estConfig", data: { estConfig: {} } },
        { field: "acmeConfig", data: { acmeConfig: {} } },
        { field: "scepConfig", data: { scepConfig: {} } }
      ])("refuses an update that sets $field, as creating one would", async ({ data }) => {
        const update = service.updateProfile({ ...mockActor, profileId: "profile-123", data: data as never });

        await expect(update).rejects.toBeInstanceOf(PermissionDeniedError);
        await expect(update).rejects.toThrow("You are not allowed to issue-cert on certificate-profiles");
        expect(mockCertificateProfileDAL.updateById).not.toHaveBeenCalled();
      });

      it("allows an update that leaves enrollment alone", async () => {
        await service.updateProfile({ ...mockActor, profileId: "profile-123", data: { description: "New" } });

        expect(mockCertificateProfileDAL.updateById).toHaveBeenCalled();
      });
    });

    describe("on a profile with Microsoft Autoenrollment turned on", () => {
      beforeEach(() => {
        (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(inActorOrg(sampleProfile));
        (mockCertificateProfileDAL.updateById as any).mockResolvedValue(sampleProfile);
        mockPkiApplicationProfileDAL.findAllByProfileId.mockResolvedValue([
          {
            applicationId: "application-123",
            applicationName: "Windows fleet",
            profileId: "profile-123",
            microsoftAutoenrollmentConfigId: "msae-123"
          }
        ]);
        (mockCertificateAuthorityDAL.findByIdWithAssociatedCa as any).mockResolvedValue({
          id: "ca-123",
          externalCa: null,
          internalCa: { keyAlgorithm: "RSA_2048" }
        });
      });

      it("refuses an elliptic curve default key on its RSA certificate authority", async () => {
        await expect(
          service.updateProfile({
            ...mockActor,
            profileId: "profile-123",
            data: { defaults: { keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 } }
          })
        ).rejects.toThrow(/on for profile 'test-profile' in application 'Windows fleet'.*ECDSA P256 keys/);
        expect(mockCertificateProfileDAL.updateById).not.toHaveBeenCalled();
      });

      it("refuses clearing the defaults when the policy does not allow the RSA 2048 key Windows then asks for", async () => {
        (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(
          inActorOrg({
            ...sampleProfile,
            defaults: { keyAlgorithm: CertKeyAlgorithm.RSA_4096 }
          })
        );
        (mockCertificatePolicyDAL.findById as any).mockResolvedValue({ id: "policy-123" });
        mockCertificatePolicyService.validateRequestAgainstPolicy.mockImplementationOnce(
          (_policy: unknown, request: { keyAlgorithm?: string }) => ({
            isValid: request.keyAlgorithm !== CertKeyAlgorithm.RSA_2048,
            errors: [],
            warnings: []
          })
        );

        await expect(
          service.updateProfile({ ...mockActor, profileId: "profile-123", data: { defaults: null } })
        ).rejects.toThrow(
          /profile 'test-profile' in application 'Windows fleet'\. This change would stop it working: .*no default key algorithm, so Windows requests RSA 2048 keys/
        );
        expect(mockCertificateProfileDAL.transaction).not.toHaveBeenCalled();
      });

      it("re-checks under a lock on the policy, reading inside the transaction", async () => {
        (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(
          inActorOrg({
            ...sampleProfile,
            defaults: { keyAlgorithm: CertKeyAlgorithm.RSA_4096 }
          })
        );
        (mockCertificateProfileDAL.transaction as any).mockImplementationOnce(
          async (fn: (tx: string) => Promise<unknown>) => fn("tx")
        );
        (mockCertificatePolicyDAL.findById as any)
          .mockResolvedValueOnce({ id: "policy-123", allowsRsa2048: true })
          .mockResolvedValueOnce({ id: "policy-123", allowsRsa2048: true })
          .mockResolvedValue({ id: "policy-123", allowsRsa2048: false });
        const allowsKeyOnPolicy = (policy: { allowsRsa2048?: boolean }, request: { keyAlgorithm?: string }) => ({
          isValid: request.keyAlgorithm !== CertKeyAlgorithm.RSA_2048 || policy.allowsRsa2048 !== false,
          errors: [],
          warnings: []
        });
        mockCertificatePolicyService.validateRequestAgainstPolicy
          .mockImplementationOnce(allowsKeyOnPolicy)
          .mockImplementationOnce(allowsKeyOnPolicy)
          .mockImplementationOnce(allowsKeyOnPolicy);

        await expect(
          service.updateProfile({ ...mockActor, profileId: "profile-123", data: { defaults: null } })
        ).rejects.toThrow(/This change would stop it working: /);
        expect(mockCertificatePolicyDAL.lockById).toHaveBeenCalledWith("policy-123", "tx");
        expect(mockPkiApplicationProfileDAL.findAllByProfileId).toHaveBeenLastCalledWith("profile-123", "tx");
        expect(mockCertificateAuthorityDAL.findByIdWithAssociatedCa).toHaveBeenLastCalledWith("ca-123", "tx");
        expect(mockCertificatePolicyDAL.findById).toHaveBeenLastCalledWith("policy-123", "tx");
        expect(mockCertificateProfileDAL.updateById).not.toHaveBeenCalled();
      });

      it("refuses a default signature algorithm the policy does not allow", async () => {
        (mockCertificatePolicyDAL.findById as any).mockResolvedValue({ id: "policy-123" });
        const refusesSha384 = (_policy: unknown, request: { signatureAlgorithm?: string }) => ({
          isValid: request.signatureAlgorithm !== "RSA-SHA384",
          errors: [],
          warnings: []
        });
        mockCertificatePolicyService.validateRequestAgainstPolicy
          .mockImplementationOnce(refusesSha384)
          .mockImplementationOnce(refusesSha384)
          .mockImplementationOnce(refusesSha384);

        await expect(
          service.updateProfile({
            ...mockActor,
            profileId: "profile-123",
            data: { defaults: { keyAlgorithm: CertKeyAlgorithm.RSA_2048, signatureAlgorithm: "RSA-SHA384" } as never }
          })
        ).rejects.toThrow(/asks Windows to sign its requests with RSA-SHA384/);
        expect(mockCertificateProfileDAL.updateById).not.toHaveBeenCalled();
      });

      it("allows edits that keep the certificate authority and key algorithm", async () => {
        await service.updateProfile({ ...mockActor, profileId: "profile-123", data: { description: "New" } });

        expect(mockPkiApplicationProfileDAL.findAllByProfileId).not.toHaveBeenCalled();
        expect(mockCertificateProfileDAL.updateById).toHaveBeenCalled();
      });
    });

    const updateData = {
      slug: "updated-profile",
      description: "Updated description"
    };

    beforeEach(() => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(inActorOrg(sampleProfile));
      (mockCertificateProfileDAL.updateById as any).mockResolvedValue({
        ...sampleProfile,
        ...updateData,
        enrollmentType: EnrollmentType.API // Ensure enrollmentType is explicitly included
      });
    });

    it("should update profile successfully", async () => {
      const result = await service.updateProfile({
        ...mockActor,
        profileId: "profile-123",
        data: updateData
      });

      expect(result.slug).toBe("updated-profile");
      expect(mockCertificateProfileDAL.findByIdWithOwnerOrgId).toHaveBeenCalledWith("profile-123");
      expect(mockCertificateProfileDAL.updateById).toHaveBeenCalledWith("profile-123", updateData, undefined);
    });

    it("renames a profile whose stored composite default its CA can't issue, but refuses saving that default", async () => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(
        inActorOrg({ ...sampleProfile, defaults: { keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512 } })
      );
      (mockCertificateAuthorityDAL.findByIdWithAssociatedCa as any).mockResolvedValue({
        id: "ca-123",
        name: "issuing-ca",
        externalCa: null,
        internalCa: { keyAlgorithm: CertKeyAlgorithm.ECDSA_P384 }
      });

      await service.updateProfile({ ...mockActor, profileId: "profile-123", data: { slug: "renamed-profile" } });
      expect(mockCertificateProfileDAL.updateById).toHaveBeenCalled();

      await expect(
        service.updateProfile({
          ...mockActor,
          profileId: "profile-123",
          data: { defaults: { keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512 } }
        })
      ).rejects.toThrow(/composite/);
    });

    it("renames a profile whose stored preset extension carries the opposite criticality, but refuses resubmitting it", async () => {
      const storedDefaults = { customExtensions: [{ oid: "1.3.6.1.4.1.311.21.10", critical: true }] };
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(
        inActorOrg({ ...sampleProfile, defaults: storedDefaults })
      );
      (mockCertificateAuthorityDAL.findByIdWithAssociatedCa as any).mockResolvedValue({
        id: "ca-123",
        externalCa: null
      });
      (mockCertificatePolicyDAL.findById as any).mockResolvedValue({
        ...samplePolicy,
        customExtensions: [{ oid: "1.3.6.1.4.1.311.21.10", allowed: ["*"] }]
      });

      await service.updateProfile({ ...mockActor, profileId: "profile-123", data: { description: "Renamed" } });
      expect(mockCertificateProfileDAL.updateById).toHaveBeenCalled();

      await expect(
        service.updateProfile({ ...mockActor, profileId: "profile-123", data: { defaults: storedDefaults } })
      ).rejects.toThrow("always emitted as non-critical");
    });

    describe("revalidating a stored composite default when only its context changes", () => {
      const compositeCa = { id: "ca-123", name: "issuing-ca", externalCa: null, projectId: "project-123" };

      beforeEach(() => {
        (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(
          inActorOrg({ ...sampleProfile, defaults: { keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512 } })
        );
        (mockCertificateAuthorityDAL.findByIdWithAssociatedCa as any).mockResolvedValue({
          ...compositeCa,
          internalCa: { keyAlgorithm: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512 }
        });
        (mockCertificatePolicyDAL.findById as any).mockResolvedValue(samplePolicy);
      });

      it("refuses switching it to SCEP enrollment on its composite CA", async () => {
        await expect(
          service.updateProfile({
            ...mockActor,
            profileId: "profile-123",
            data: { enrollmentType: EnrollmentType.SCEP } as never
          })
        ).rejects.toThrow(/composite/);
        expect(mockCertificateProfileDAL.updateById).not.toHaveBeenCalled();
      });
    });

    it("should throw NotFoundError when profile not found", async () => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(null);

      await expect(
        service.updateProfile({
          ...mockActor,
          profileId: "profile-123",
          data: updateData
        })
      ).rejects.toThrow(NotFoundError);
    });

    it("checks updated default SANs against the policy", async () => {
      (mockCertificatePolicyDAL.findById as any).mockResolvedValue(samplePolicy);

      await service.updateProfile({
        ...mockActor,
        profileId: "profile-123",
        data: {
          defaults: { subjectAltNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "*.example.com" }] }
        }
      });
      expect(mockCertificatePolicyService.validateRequestAgainstPolicy).toHaveBeenCalledWith(
        samplePolicy,
        expect.objectContaining({
          subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "*.example.com" }]
        }),
        { skipRequired: true }
      );
    });

    it("should load the existing certificate policy when updating", async () => {
      (mockCertificatePolicyDAL.findById as any).mockResolvedValue(samplePolicy);

      await service.updateProfile({
        ...mockActor,
        profileId: "profile-123",
        data: updateData
      });

      expect(mockCertificatePolicyDAL.findById).toHaveBeenCalledWith("policy-123");
    });
  });

  describe("getProfileById", () => {
    it("should return profile successfully", async () => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue({
        ...sampleProfile,
        ownerOrgId: mockActor.actor.org.id
      });

      const result = await service.getProfileById({
        ...mockActor,
        profileId: "profile-123"
      });

      expect(result).toMatchObject(sampleProfile);
      expect(mockCertificateProfileDAL.findByIdWithOwnerOrgId).toHaveBeenCalledWith("profile-123");
    });

    it("should answer a profile in another organization like a missing one", async () => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue({
        ...sampleProfile,
        ownerOrgId: "other-org"
      });

      await expect(service.getProfileById({ ...mockActor, profileId: "profile-123" })).rejects.toThrow(
        "Certificate profile with ID 'profile-123' not found. List your organization's certificate profiles with GET /api/v1/cert-manager/certificate-profiles to find the right ID."
      );
      expect(getProjectPermissionMock).not.toHaveBeenCalled();
    });

    it("should throw NotFoundError when profile not found", async () => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(null);

      await expect(
        service.getProfileById({
          ...mockActor,
          profileId: "profile-123"
        })
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe("getProfileByIdWithConfigs", () => {
    it("should return profile with configs successfully", async () => {
      (mockCertificateProfileDAL.findByIdWithConfigs as any).mockResolvedValue(sampleProfileWithConfigs);

      const result = await service.getProfileByIdWithConfigs({
        ...mockActor,
        profileId: "profile-123"
      });

      expect(result).toEqual(sampleProfileWithConfigs);
      expect(mockCertificateProfileDAL.findByIdWithConfigs).toHaveBeenCalledWith("profile-123");
    });

    it("should throw NotFoundError when profile not found", async () => {
      (mockCertificateProfileDAL.findByIdWithConfigs as any).mockResolvedValue(null);

      await expect(
        service.getProfileByIdWithConfigs({
          ...mockActor,
          profileId: "profile-123"
        })
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe("getProfileBySlug", () => {
    it("should return profile by slug successfully", async () => {
      (mockCertificateProfileDAL.findBySlugAndProjectId as any).mockResolvedValue(sampleProfile);

      const result = await service.getProfileBySlug({
        ...mockActor,
        projectId: "project-123",
        slug: "test-profile"
      });

      expect(result).toEqual(sampleProfile);
      expect(mockCertificateProfileDAL.findBySlugAndProjectId).toHaveBeenCalledWith("test-profile", "project-123");
    });

    it("should throw NotFoundError when profile not found", async () => {
      (mockCertificateProfileDAL.findBySlugAndProjectId as any).mockResolvedValue(null);

      await expect(
        service.getProfileBySlug({
          ...mockActor,
          projectId: "project-123",
          slug: "nonexistent"
        })
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe("listProfiles", () => {
    const mockProfiles = [sampleProfile];

    beforeEach(() => {
      (mockCertificateProfileDAL.findByProjectId as any).mockResolvedValue(mockProfiles);
      (mockCertificateProfileDAL.countByProjectId as any).mockResolvedValue(1);
    });

    it("should list profiles successfully", async () => {
      const result = await service.listProfiles({
        ...mockActor,
        projectId: "project-123"
      });

      expect(result.profiles).toEqual(mockProfiles);
      expect(result.totalCount).toBe(1);
      expect(mockCertificateProfileDAL.findByProjectId).toHaveBeenCalledWith(
        "project-123",
        {
          offset: 0,
          limit: 20,
          search: undefined,
          enrollmentType: undefined,
          caId: undefined,
          issuerType: undefined
        },
        { allowRules: [], forbidRules: [] }
      );
    });

    it("should list profiles with filters", async () => {
      await service.listProfiles({
        ...mockActor,
        projectId: "project-123",
        offset: 10,
        limit: 5,
        search: "test",
        enrollmentType: EnrollmentType.API,
        caId: "ca-123"
      });

      expect(mockCertificateProfileDAL.findByProjectId).toHaveBeenCalledWith(
        "project-123",
        {
          offset: 10,
          limit: 5,
          search: "test",
          enrollmentType: EnrollmentType.API,
          caId: "ca-123",
          issuerType: undefined
        },
        { allowRules: [], forbidRules: [] }
      );
    });
  });

  describe("deleteProfile", () => {
    beforeEach(() => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(inActorOrg(sampleProfile));
      (mockCertificateProfileDAL.isProfileInUse as any).mockResolvedValue(false);
      (mockCertificateProfileDAL.deleteById as any).mockResolvedValue(sampleProfile);
    });

    it("should delete profile successfully", async () => {
      const result = await service.deleteProfile({
        ...mockActor,
        profileId: "profile-123"
      });

      expect(result).toEqual(sampleProfile);
      expect(mockCertificateProfileDAL.findByIdWithOwnerOrgId).toHaveBeenCalledWith("profile-123");
      expect(mockCertificateProfileDAL.deleteById).toHaveBeenCalledWith("profile-123", undefined);
    });

    it("should throw NotFoundError when profile not found", async () => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(null);

      await expect(
        service.deleteProfile({
          ...mockActor,
          profileId: "profile-123"
        })
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe("a caller without the item role", () => {
    beforeEach(() => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(inActorOrg(sampleProfile));
      mockPkiResourcePermissionService.getResourcePermission.mockResolvedValue(Permission.fromRules({ rules: [] }));
    });

    it("names the profile when refusing an edit", async () => {
      await expect(
        service.updateProfile({ ...mockActor, profileId: "profile-123", data: { description: "changed" } })
      ).rejects.toThrow(`on certificate profile '${sampleProfile.slug}' to change it`);
      expect(mockCertificateProfileDAL.updateById).not.toHaveBeenCalled();
    });

    it("names the profile when refusing a delete", async () => {
      await expect(service.deleteProfile({ ...mockActor, profileId: "profile-123" })).rejects.toThrow(
        `on certificate profile '${sampleProfile.slug}' to delete it`
      );
      expect(mockCertificateProfileDAL.deleteById).not.toHaveBeenCalled();
    });
  });

  describe("getProfileCertificates", () => {
    const mockCertificates = [
      {
        id: "cert-123",
        serialNumber: "123456",
        cn: "example.com",
        status: "active",
        notBefore: new Date(),
        notAfter: new Date(),
        isRevoked: false,
        createdAt: new Date()
      }
    ];

    beforeEach(() => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(inActorOrg(sampleProfile));
      (mockCertificateProfileDAL.getCertificatesByProfile as any).mockResolvedValue(mockCertificates);
    });

    it("should get profile certificates successfully", async () => {
      const result = await service.getProfileCertificates({
        ...mockActor,
        profileId: "profile-123"
      });

      expect(result).toEqual(mockCertificates);
      expect(mockCertificateProfileDAL.findByIdWithOwnerOrgId).toHaveBeenCalledWith("profile-123");
      expect(mockCertificateProfileDAL.getCertificatesByProfile).toHaveBeenCalledWith(
        "profile-123",
        {
          offset: 0,
          limit: 20,
          status: undefined,
          search: undefined
        },
        expect.anything()
      );
    });

    it("should get profile certificates with filters", async () => {
      await service.getProfileCertificates({
        ...mockActor,
        profileId: "profile-123",
        offset: 10,
        limit: 5,
        status: CertStatus.ACTIVE,
        search: "example"
      });

      expect(mockCertificateProfileDAL.getCertificatesByProfile).toHaveBeenCalledWith(
        "profile-123",
        {
          offset: 10,
          limit: 5,
          status: CertStatus.ACTIVE,
          search: "example"
        },
        expect.anything()
      );
    });

    it("should refuse an actor who can read the profile but not the project's certificates", async () => {
      getProjectPermissionMock.mockResolvedValueOnce(
        Permission.fromRules({
          rules: [
            {
              action: ProjectPermissionCertificateProfileActions.Read,
              subject: ProjectPermissionSub.CertificateProfiles
            }
          ]
        })
      );

      await expect(service.getProfileCertificates({ ...mockActor, profileId: "profile-123" })).rejects.toThrow(
        PermissionDeniedError
      );
      expect(mockCertificateProfileDAL.getCertificatesByProfile).not.toHaveBeenCalled();
    });

    it("should throw NotFoundError when profile not found", async () => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(null);

      await expect(
        service.getProfileCertificates({
          ...mockActor,
          profileId: "profile-123"
        })
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe("comprehensive certificate profile scenarios", () => {
    describe("profile configuration validation", () => {
      it("should validate EST enrollment configuration", async () => {
        const estProfileData = {
          slug: "est-profile",
          description: "Profile with EST enrollment",
          enrollmentType: EnrollmentType.EST,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          estConfig: {
            disableBootstrapCaValidation: false,
            passphrase: "secret-passphrase",
            caChain:
              "-----BEGIN CERTIFICATE-----\nMIIC+DCCAeCgAwIBAgIUBmCvLQ7l6CmNYjGeGXqIaS9LPuUwDQYJKoZIhvcNAQEL\nBQAwFDESMBAGA1UEChMJSW5maXNpY2FsMB4XDTI1MTAxNzE1MjczMFoXDTM1MTAx\nNzAwMDAwMFowFDESMBAGA1UEChMJSW5maXNpY2FsMIIBIjANBgkqhkiG9w0BAQEF\nAAOCAQ8AMIIBCgKCAQEAqRS0ZKh44Y1GHvD4/ryduaelVtfvqkdCmhxpCp7OTjIA\n/gPuVoBA31gxqMVcpDgIAk8dfqds0WFzFe2byhbBalNm3+FSYJkEKa1mdCnqM/mL\nt6O0V/dPv2dcepDluwWbHJIuFf5elH1F8eeyqZV5w6c980lOyDO0DVNqB6pjGlPq\njEVcvEdEtGSfIX3B2tmODilwUvl/lGjhnK6ghfots7i1Xno9VAY/YTqR0T+lyPx4\n23r+22gstJ7XCLA7aqfRyFyYaVKqubHPBwz2qKiBTc3Shc3ii/OHc5KjTpADNRDv\nvH7X5kOXYtdpGbMsJ1uY+MPwfbOVkxy4tg4HFejmyQIDAQABo0IwQDAPBgNVHRMB\nAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBBjAdBgNVHQ4EFgQUpshrlfvvw+zkoLKf\nxNUYD92/YxIwDQYJKoZIhvcNAQELBQADggEBAAWDMNe8HnoOPHF1sIUcCvJjBeUz\neB++l5Er9P+UPpkSr7+KpD+9DQGWmaOT57Vp7nBYXd42828h+cq7KEG2w5Uf6fYD\nBuitrzj2IzNznvKwOMh/qAePC17tH4mnkSnsJCMg6cvG99GG+vQoMQW7+D6VshIH\nm5hNThNGSPznk+eNk+NlIIVzD4autRn+U5geYzDaZIWfmx95gwCPK2VVw1IDExA+\naQiZi4g1JviUB97E92rZzX+Ai4GYk+CKQTxAiZPZ2M9gRFLrjKIGbRu7FaL+9lwU\nWnax4HJZ/cdVUtVp8VgaAOy7qvl5WGZ4eLopLhMkW3RyPiFr4+M3vNJocqU=\n-----END CERTIFICATE-----"
          }
        };

        (mockCertificatePolicyDAL.findById as any).mockResolvedValue(samplePolicy);
        (mockCertificateProfileDAL.findByNameAndProjectId as any).mockResolvedValue(null);
        (mockCertificateProfileDAL.findBySlugAndProjectId as any).mockResolvedValue(null);
        (mockCertificateProfileDAL.create as any).mockResolvedValue({
          ...sampleProfile,
          enrollmentType: EnrollmentType.EST,
          estConfigId: "est-config-123"
        });

        const result = await service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: estProfileData
        });

        expect(result.enrollmentType).toBe(EnrollmentType.EST);
        expect(mockEstEnrollmentConfigDAL.create).toHaveBeenCalledWith(
          {
            disableBootstrapCaValidation: estProfileData.estConfig.disableBootstrapCaValidation,
            hashedPassphrase: "mocked-hash",
            encryptedCaChain: Buffer.from("encrypted-data")
          },
          undefined
        );
      });

      it("should handle profile slug uniqueness validation", async () => {
        vi.clearAllMocks();

        const duplicateSlugData = {
          slug: "different-profile-name",
          description: "Profile with duplicate slug",
          enrollmentType: EnrollmentType.API,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          apiConfig: {
            autoRenew: true,
            renewBeforeDays: 30
          }
        };

        (mockCertificatePolicyDAL.findById as any).mockResolvedValue(samplePolicy);
        (mockCertificateProfileDAL.findBySlugAndProjectId as any).mockResolvedValue(sampleProfile);

        await expect(
          service.createProfile({
            ...mockActor,
            projectId: "project-123",
            data: duplicateSlugData
          })
        ).rejects.toThrow(ConflictError);
      });

      it("should validate auto-renewal configuration", async () => {
        const autoRenewData = {
          slug: "auto-renew-profile",
          description: "Profile with auto-renewal",
          enrollmentType: EnrollmentType.API,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          apiConfig: {
            autoRenew: true,
            renewBeforeDays: 7
          }
        };

        (mockCertificatePolicyDAL.findById as any).mockResolvedValue(samplePolicy);
        (mockCertificateProfileDAL.findByNameAndProjectId as any).mockResolvedValue(null);
        (mockCertificateProfileDAL.findBySlugAndProjectId as any).mockResolvedValue(null);
        (mockCertificateProfileDAL.create as any).mockResolvedValue({
          ...sampleProfile,
          apiConfigId: "api-config-123",
          enrollmentType: EnrollmentType.API
        });

        const result = await service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: autoRenewData
        });

        expect(mockApiEnrollmentConfigDAL.create).toHaveBeenCalledWith(
          {
            autoRenew: true,
            renewBeforeDays: 7
          },
          undefined
        );
        expect(result).toBeDefined();
      });
    });

    describe("profile lifecycle management", () => {
      it("should handle profile updates with enrollment type changes", async () => {
        const currentProfile = {
          ...sampleProfile,
          enrollmentType: EnrollmentType.API,
          apiConfigId: "api-config-123",
          estConfigId: null
        };

        const updateToEst = {
          enrollmentType: EnrollmentType.EST,
          estConfigId: "est-config-123",
          apiConfigId: null
        };

        (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(inActorOrg(currentProfile));
        (mockCertificateProfileDAL.updateById as any).mockResolvedValue({
          ...currentProfile,
          enrollmentType: EnrollmentType.EST,
          estConfigId: "est-config-123",
          apiConfigId: null
        });

        const result = await service.updateProfile({
          ...mockActor,
          profileId: "profile-123",
          data: updateToEst
        });

        expect(mockEstEnrollmentConfigDAL.create).not.toHaveBeenCalled();
        expect(result.enrollmentType).toBe(EnrollmentType.EST);
      });

      it("should allow deletion of profiles", async () => {
        (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(inActorOrg(sampleProfile));
        (mockCertificateProfileDAL.deleteById as any).mockResolvedValue(sampleProfile);

        const result = await service.deleteProfile({
          ...mockActor,
          profileId: "profile-123"
        });

        expect(result).toEqual(sampleProfile);
        expect(mockCertificateProfileDAL.deleteById).toHaveBeenCalledWith("profile-123", undefined);
      });
    });

    describe("certificate management", () => {
      it("should filter certificates by status", async () => {
        const activeCerts = [
          {
            id: "cert-1",
            serialNumber: "123456",
            cn: "example.com",
            status: "active",
            notBefore: new Date(),
            notAfter: new Date(),
            isRevoked: false,
            createdAt: new Date()
          }
        ];

        (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(inActorOrg(sampleProfile));
        (mockCertificateProfileDAL.getCertificatesByProfile as any).mockResolvedValue(activeCerts);

        const result = await service.getProfileCertificates({
          ...mockActor,
          profileId: "profile-123",
          status: CertStatus.ACTIVE
        });

        expect(result).toEqual(activeCerts);
        expect(mockCertificateProfileDAL.getCertificatesByProfile).toHaveBeenCalledWith(
          "profile-123",
          {
            offset: 0,
            limit: 20,
            status: CertStatus.ACTIVE,
            search: undefined
          },
          expect.anything()
        );
      });

      it("should search certificates by common name", async () => {
        const searchResults = [
          {
            id: "cert-1",
            serialNumber: "123456",
            cn: "api.example.com",
            status: "active",
            notBefore: new Date(),
            notAfter: new Date(),
            isRevoked: false,
            createdAt: new Date()
          }
        ];

        (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue(inActorOrg(sampleProfile));
        (mockCertificateProfileDAL.getCertificatesByProfile as any).mockResolvedValue(searchResults);

        const result = await service.getProfileCertificates({
          ...mockActor,
          profileId: "profile-123",
          search: "api.example"
        });

        expect(result).toEqual(searchResults);
        expect(mockCertificateProfileDAL.getCertificatesByProfile).toHaveBeenCalledWith(
          "profile-123",
          {
            offset: 0,
            limit: 20,
            status: undefined,
            search: "api.example"
          },
          expect.anything()
        );
      });
    });

    describe("error scenarios", () => {
      it("should handle database connection errors gracefully", async () => {
        (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockRejectedValue(
          new Error("Database connection failed")
        );

        await expect(
          service.getProfileById({
            ...mockActor,
            profileId: "profile-123"
          })
        ).rejects.toThrow("Database connection failed");
      });

      it("should handle invalid template reference during profile creation", async () => {
        const profileData = {
          slug: "invalid-template-profile",
          description: "Profile with invalid template",
          enrollmentType: EnrollmentType.API,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "nonexistent-template",
          apiConfig: {
            autoRenew: false
          }
        };

        (mockCertificatePolicyDAL.findById as any).mockResolvedValue(null);

        await expect(
          service.createProfile({
            ...mockActor,
            projectId: "project-123",
            data: profileData
          })
        ).rejects.toThrow(NotFoundError);

        expect(mockCertificatePolicyDAL.findById).toHaveBeenCalledWith("nonexistent-template");
      });

      it("should handle concurrent profile creation conflicts", async () => {
        const conflictingData = {
          slug: "concurrent-profile",
          description: "Profile created concurrently",
          enrollmentType: EnrollmentType.API,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          apiConfig: {
            autoRenew: false
          }
        };

        (mockCertificatePolicyDAL.findById as any).mockResolvedValue(samplePolicy);
        (mockCertificateProfileDAL.findByNameAndProjectId as any).mockResolvedValue(null);
        (mockCertificateProfileDAL.findBySlugAndProjectId as any).mockResolvedValue(null);
        (mockCertificateProfileDAL.create as any).mockRejectedValue(new Error("Unique constraint violation"));

        await expect(
          service.createProfile({
            ...mockActor,
            projectId: "project-123",
            data: conflictingData
          })
        ).rejects.toThrow("Unique constraint violation");
      });
    });

    describe("permission and security", () => {
      it("should validate project ownership for cross-project template access", async () => {
        const crossProjectData = {
          slug: "cross-project-profile",
          description: "Profile using template from different project",
          enrollmentType: EnrollmentType.API,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "template-456",
          apiConfig: {
            autoRenew: false
          }
        };

        const foreignTemplate = {
          id: "template-456",
          projectId: "different-project-456",
          slug: "foreign-template"
        };

        (mockCertificatePolicyDAL.findById as any).mockResolvedValue(foreignTemplate);

        await expect(
          service.createProfile({
            ...mockActor,
            projectId: "project-123",
            data: crossProjectData
          })
        ).rejects.toThrow(NotFoundError);
      });

      it("should validate slug format constraints", async () => {
        const invalidSlugData = {
          slug: "invalid-slug-profile",
          description: "Profile with invalid slug format",
          enrollmentType: EnrollmentType.API,
          issuerType: IssuerType.CA,
          caId: "ca-123",
          certificatePolicyId: "policy-123",
          apiConfig: {
            autoRenew: false
          }
        };

        (mockCertificatePolicyDAL.findById as any).mockResolvedValue(samplePolicy);
        (mockCertificateProfileDAL.findByNameAndProjectId as any).mockResolvedValue(null);
        (mockCertificateProfileDAL.findBySlugAndProjectId as any).mockResolvedValue(null);
        (mockCertificateProfileDAL.create as any).mockResolvedValue({
          ...sampleProfile,
          slug: invalidSlugData.slug,
          enrollmentType: EnrollmentType.API
        });

        const result = await service.createProfile({
          ...mockActor,
          projectId: "project-123",
          data: invalidSlugData
        });

        expect(result.slug).toBe(invalidSlugData.slug);
      });
    });
  });

  describe("a profile in another organization", () => {
    const notFoundMessage =
      "Certificate profile with ID 'profile-123' not found. List your organization's certificate profiles with GET /api/v1/cert-manager/certificate-profiles to find the right ID.";

    it.each([
      [
        "updateProfile",
        () => service.updateProfile({ ...mockActor, profileId: "profile-123", data: { description: "x" } })
      ],
      ["deleteProfile", () => service.deleteProfile({ ...mockActor, profileId: "profile-123" })],
      ["getProfileCertificates", () => service.getProfileCertificates({ ...mockActor, profileId: "profile-123" })],
      [
        "getLatestActiveCertificateBundle",
        () => service.getLatestActiveCertificateBundle({ ...mockActor, profileId: "profile-123" })
      ]
    ])("%s answers like a missing profile", async (_name, call) => {
      (mockCertificateProfileDAL.findByIdWithOwnerOrgId as any).mockResolvedValue({
        ...sampleProfile,
        ownerOrgId: "other-org"
      });

      await expect(call()).rejects.toThrow(notFoundMessage);
      expect(getProjectPermissionMock).not.toHaveBeenCalled();
    });

    it.each([
      [
        "getEstConfigurationByProfile",
        () => service.getEstConfigurationByProfile({ ...mockActor, profileId: "profile-123" })
      ],
      ["revealAcmeEabSecret", () => service.revealAcmeEabSecret({ ...mockActor, profileId: "profile-123" })]
    ])("%s answers like a missing profile", async (_name, call) => {
      (mockCertificateProfileDAL.findByIdWithConfigs as any).mockResolvedValue({
        ...sampleProfileWithConfigs,
        project: { ...sampleProfileWithConfigs.project, orgId: "other-org" }
      });

      await expect(call()).rejects.toThrow(notFoundMessage);
      expect(getProjectPermissionMock).not.toHaveBeenCalled();
    });
  });

  describe("getEstConfigurationByProfile", () => {
    it("should return EST configuration for valid EST profile", async () => {
      const profileId = "profile-123";
      const mockProfile = {
        ...sampleProfileWithConfigs,
        id: profileId,
        enrollmentType: EnrollmentType.EST,
        estConfig: {
          id: "est-config-123",
          disableBootstrapCaValidation: false,
          passphrase: "",
          caChain: "mock-ca-chain"
        }
      } as TCertificateProfileWithConfigs;

      (mockCertificateProfileDAL.findByIdWithConfigs as any).mockResolvedValue(mockProfile);

      const result = await service.getEstConfigurationByProfile({ ...mockActor, profileId });

      expect(result).toEqual({
        orgId: "project-123",
        isEnabled: true,
        caChain: "mock-ca-chain",
        disableBootstrapCertValidation: false,
        hashedPassphrase: ""
      });
    });

    it("should throw NotFoundError when profile doesn't exist", async () => {
      const profileId = "non-existent-profile";
      (mockCertificateProfileDAL.findByIdWithConfigs as any).mockResolvedValue(null);

      await expect(service.getEstConfigurationByProfile({ ...mockActor, profileId })).rejects.toThrow(NotFoundError);
    });

    it("should throw ForbiddenRequestError when profile is not configured for EST enrollment", async () => {
      const profileId = "profile-123";
      const mockProfile = {
        ...sampleProfileWithConfigs,
        id: profileId,
        enrollmentType: EnrollmentType.API, // Wrong enrollment type
        estConfig: {
          id: "est-config-123",
          disableBootstrapCaValidation: false,
          passphrase: "",
          caChain: "mock-ca-chain"
        }
      } as TCertificateProfileWithConfigs;

      (mockCertificateProfileDAL.findByIdWithConfigs as any).mockResolvedValue(mockProfile);

      await expect(service.getEstConfigurationByProfile({ ...mockActor, profileId })).rejects.toThrow(
        ForbiddenRequestError
      );
      await expect(service.getEstConfigurationByProfile({ ...mockActor, profileId })).rejects.toThrow(
        "This certificate profile's enrollment method is API, not EST. Use a profile whose enrollment method is EST, or request the certificate through API."
      );
    });

    it("should throw NotFoundError when EST configuration is missing", async () => {
      const profileId = "profile-123";
      const mockProfile = {
        ...sampleProfileWithConfigs,
        id: profileId,
        enrollmentType: EnrollmentType.EST,
        estConfig: undefined // Missing EST config
      } as TCertificateProfileWithConfigs;

      (mockCertificateProfileDAL.findByIdWithConfigs as any).mockResolvedValue(mockProfile);

      await expect(service.getEstConfigurationByProfile({ ...mockActor, profileId })).rejects.toThrow(NotFoundError);
      await expect(service.getEstConfigurationByProfile({ ...mockActor, profileId })).rejects.toThrow(
        "EST configuration not found for this profile"
      );
    });
  });
});

describe("profileDefaultsViolationError", () => {
  it("adds the ttlDays advice only when a violation is about the TTL", () => {
    const ttlError = profileDefaultsViolationError(
      [describeTtlExceedsMax("30d", "'12h'", "12h"), "Key usage 'crl_sign' is denied by this policy"],
      true
    );
    expect(ttlError.message).toContain("set defaults.ttlDays to a whole number of days");
    expect(ttlError.message).toContain("Otherwise, and for EST, SCEP and ACME, raise the policy's maximum.");

    const keyUsageError = profileDefaultsViolationError(["Key usage 'crl_sign' is denied by this policy"]);
    expect(keyUsageError.message).not.toContain("ttlDays");
    expect(keyUsageError.message).toContain(
      "do not meet the certificate policy: Key usage 'crl_sign' is denied by this policy."
    );
  });
});

describe("enrollmentTypeMismatchError", () => {
  it("names enrollment types by their display names", () => {
    expect(enrollmentTypeMismatchError("microsoft-autoenrollment", "api").message).toBe(
      "This certificate profile's enrollment method is Microsoft Autoenrollment, not API. Use a profile whose enrollment method is API, or request the certificate through Microsoft Autoenrollment."
    );
  });
});
