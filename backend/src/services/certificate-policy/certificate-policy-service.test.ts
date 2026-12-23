/* eslint-disable no-await-in-loop */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { ForbiddenError } from "@casl/ability";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";

import {
  CertExtendedKeyUsageType,
  CertKeyUsageType,
  CertSubjectAlternativeNameType,
  CertSubjectAttributeType
} from "../certificate-common/certificate-constants";
import { buildSubjectAlternativeNamesFromTemplate } from "../certificate-common/certificate-utils";
import { TCertificatePolicyDALFactory } from "./certificate-policy-dal";
import { RequestReference } from "./certificate-policy-fns";
import { certificatePolicyServiceFactory, TCertificatePolicyServiceFactory } from "./certificate-policy-service";
import {
  TCertificatePolicy,
  TCertificatePolicyInsert,
  TCertificateRequest,
  TTemplateV2Policy
} from "./certificate-policy-types";

enum CertAttributeRule {
  ALLOW = "allow",
  DENY = "deny",
  REQUIRE = "require"
}

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), isCloud: false }) };
});

describe("CertificatePolicyService", () => {
  let service: TCertificatePolicyServiceFactory;

  const mockCertificatePolicyDAL = {
    findBySlugAndProjectId: vi.fn(),
    create: vi.fn(),
    findById: vi.fn(),
    updateById: vi.fn(),
    deleteById: vi.fn(),
    findByProjectId: vi.fn(),
    countByProjectId: vi.fn(),
    isPolicyInUse: vi.fn(),
    getProfilesUsingPolicy: vi.fn(),
    findMicrosoftAutoenrollmentProfiles: vi.fn(),
    lockById: vi.fn(),
    findByNameAndProjectId: vi.fn(),
    transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback("tx")),
    find: vi.fn(),
    findOne: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    insertMany: vi.fn(),
    batchInsert: vi.fn(),
    upsert: vi.fn(),
    countDocuments: vi.fn()
  } as any;

  const mockActor = {
    actor: {
      principal: { type: ActorType.USER, id: "user-123", authMethod: AuthMethod.EMAIL },
      org: { id: "org-123" }
    } as unknown as TActorContext
  };

  const samplePolicy: TTemplateV2Policy = {
    subject: [
      {
        type: CertSubjectAttributeType.COMMON_NAME,
        allowed: ["*.example.com", "example.com"]
      },
      {
        type: CertSubjectAttributeType.ORGANIZATION,
        allowed: ["Example Inc", "Example Corp"],
        denied: ["Malicious Corp"]
      }
    ],
    sans: [
      {
        type: CertSubjectAlternativeNameType.DNS_NAME,
        allowed: ["*.example.com", "*.api.example.com"],
        required: ["api.example.com"]
      },
      {
        type: CertSubjectAlternativeNameType.EMAIL,
        required: ["admin@example.com"],
        denied: ["blocked@example.com"]
      }
    ],
    keyUsages: {
      required: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
      allowed: [CertKeyUsageType.DATA_ENCIPHERMENT]
    },
    extendedKeyUsages: {
      required: [CertExtendedKeyUsageType.SERVER_AUTH],
      allowed: [CertExtendedKeyUsageType.CLIENT_AUTH]
    },
    validity: {
      max: "90d"
    },
    algorithms: {
      signature: ["SHA256-RSA", "SHA256-ECDSA"],
      keyAlgorithm: ["RSA-2048", "RSA-4096", "ECDSA-P256"]
    }
  };

  const sampleTemplate: TCertificatePolicy = {
    id: "template-123",
    projectId: "project-123",
    name: "web-server-template",
    description: "Template for web server certificates",
    ...samplePolicy,
    allowWildcardCertificates: true,
    createdAt: new Date(),
    updatedAt: new Date()
  };

  const dns = (value: string) => ({ type: CertSubjectAlternativeNameType.DNS_NAME, value });

  const policyWith = (overrides: Partial<TCertificatePolicy>): TCertificatePolicy => ({
    ...sampleTemplate,
    subject: undefined,
    sans: undefined,
    keyUsages: undefined,
    extendedKeyUsages: undefined,
    algorithms: undefined,
    validity: undefined,
    ...overrides
  });

  const mockPermission = {
    can: vi.fn().mockReturnValue(true),
    cannot: vi.fn().mockReturnValue(false),
    relevantRuleFor: vi.fn().mockReturnValue(null),
    rulesFor: vi.fn().mockReturnValue([]),
    rules: [],
    detectSubjectType: vi.fn().mockReturnValue("certificate-templates-v2"),
    modelName: "certificate-templates-v2",
    throwUnlessCan: vi.fn(),
    unlessCan: vi.fn().mockReturnValue({ throwUnlessCan: vi.fn() }),
    assert: vi.fn(),
    toAbility: (): unknown => mockPermission
  };

  const mockProjectPermissionService = {
    getProjectPermission: vi.fn().mockResolvedValue(mockPermission)
  };

  const mockCertManagerDomain = {
    getApplicationPermission: vi.fn().mockResolvedValue(mockPermission)
  };

  const mockProjectDAL = {
    findById: vi.fn()
  };

  const mockPkiResourcePermissionService = {
    getResourcePermission: vi.fn(),
    getEditableResourceIds: vi.fn(),
    getMyResourceRoles: vi.fn()
  };

  beforeEach(() => {
    vi.clearAllMocks();

    mockProjectDAL.findById.mockResolvedValue({ id: "project-123", orgId: "org-123" });

    vi.spyOn(ForbiddenError, "from").mockReturnValue({
      throwUnlessCan: vi.fn()
    } as any);

    mockProjectPermissionService.getProjectPermission.mockResolvedValue(mockPermission);
    mockCertManagerDomain.getApplicationPermission.mockResolvedValue(mockPermission);

    mockCertificatePolicyDAL.findByNameAndProjectId.mockResolvedValue(null);
    mockCertificatePolicyDAL.findBySlugAndProjectId.mockResolvedValue(null);

    mockPkiResourcePermissionService.getResourcePermission.mockResolvedValue(mockPermission);
    mockPkiResourcePermissionService.getEditableResourceIds.mockResolvedValue(new Set());
    mockPkiResourcePermissionService.getMyResourceRoles.mockResolvedValue({
      isProjectAdmin: true,
      rolesByResourceId: {}
    });

    service = certificatePolicyServiceFactory({
      certificatePolicyDAL: mockCertificatePolicyDAL as TCertificatePolicyDALFactory,
      projectPermissionService: mockProjectPermissionService as never,
      applicationPermissionService: mockCertManagerDomain as never,
      pkiResourcePermissionService: mockPkiResourcePermissionService,
      pkiResourceAccessService: {
        grantCreatorFullAccess: vi.fn(),
        deleteAllResourceGrants: vi.fn()
      },
      projectDAL: mockProjectDAL,
      licenseService: { getPlan: vi.fn() }
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe("composite algorithms in FIPS mode", () => {
    const compositePolicy = { algorithms: { keyAlgorithm: ["MLDSA65-Ed25519-SHA512"] } };

    it("refuses to create a policy that allows an Ed25519 composite algorithm", async () => {
      const fipsSpy = vi.spyOn(crypto, "isFipsModeEnabled").mockReturnValue(true);
      try {
        await expect(
          service.createPolicy({
            ...mockActor,
            projectId: "project-123",
            data: { name: "composite-policy", ...compositePolicy }
          })
        ).rejects.toThrow(/MLDSA65-Ed25519-SHA512 is not available because this instance runs in FIPS mode/);
        expect(mockCertificatePolicyDAL.create).not.toHaveBeenCalled();
      } finally {
        fipsSpy.mockRestore();
      }
    });

    it("refuses to update a policy to allow an Ed25519 composite algorithm", async () => {
      const fipsSpy = vi.spyOn(crypto, "isFipsModeEnabled").mockReturnValue(true);
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      try {
        await expect(
          service.updatePolicy({ ...mockActor, policyId: "policy-123", data: compositePolicy })
        ).rejects.toThrow(/MLDSA65-Ed25519-SHA512 is not available because this instance runs in FIPS mode/);
        expect(mockCertificatePolicyDAL.updateById).not.toHaveBeenCalled();
      } finally {
        fipsSpy.mockRestore();
      }
    });
  });

  describe("signature-only key allowlists", () => {
    const signatureOnlyAlgorithms = { keyAlgorithm: ["MLDSA44-ECDSA-P256-SHA256", "ML-DSA-65"] };

    it("refuses to create a policy that allows only signature-only keys but requires key encipherment", async () => {
      await expect(
        service.createPolicy({
          ...mockActor,
          projectId: "project-123",
          data: {
            name: "signature-only-policy",
            algorithms: signatureOnlyAlgorithms,
            keyUsages: { required: [CertKeyUsageType.KEY_ENCIPHERMENT] }
          }
        })
      ).rejects.toThrow(
        "key_encipherment can't be required here. This policy allows only post-quantum and composite keys, and those keys can only sign. Make this usage optional, or allow an RSA or ECDSA key algorithm."
      );
      expect(mockCertificatePolicyDAL.create).not.toHaveBeenCalled();
    });

    it("refuses to narrow a policy that requires key agreement to signature-only keys", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue({
        ...sampleTemplate,
        keyUsages: { required: [CertKeyUsageType.KEY_AGREEMENT] }
      });
      await expect(
        service.updatePolicy({ ...mockActor, policyId: "policy-123", data: { algorithms: signatureOnlyAlgorithms } })
      ).rejects.toThrow(/^key_agreement can't be required here\./);
      expect(mockCertificatePolicyDAL.updateById).not.toHaveBeenCalled();
    });

    it("allows signature-only keys with signing usages, and mixed allowlists with encipherment", async () => {
      mockCertificatePolicyDAL.create.mockResolvedValue(sampleTemplate);
      await expect(
        service.createPolicy({
          ...mockActor,
          projectId: "project-123",
          data: {
            name: "mixed-policy",
            algorithms: { keyAlgorithm: [...signatureOnlyAlgorithms.keyAlgorithm, "RSA_2048"] },
            keyUsages: { required: [CertKeyUsageType.KEY_ENCIPHERMENT] }
          }
        })
      ).resolves.not.toThrow();
    });
  });

  describe("createPolicy", () => {
    const createData: Omit<TCertificatePolicyInsert, "projectId"> = {
      name: "test-template",
      description: "Test description",
      ...samplePolicy
    };

    it("should create template with valid policy", async () => {
      mockCertificatePolicyDAL.create.mockResolvedValue(sampleTemplate);

      const result = await service.createPolicy({
        ...mockActor,
        projectId: "project-123",
        data: createData
      });

      expect(mockCertificatePolicyDAL.create).toHaveBeenCalledWith(
        {
          ...createData,
          projectId: "project-123",
          name: expect.any(String)
        },
        expect.anything()
      );
      expect(result).toEqual(sampleTemplate);
    });

    it("refuses a same-as-common-name SAN rule when the subject rules allow no common name", async () => {
      await expect(
        service.createPolicy({
          ...mockActor,
          projectId: "project-123",
          data: {
            ...createData,
            subject: [{ type: CertSubjectAttributeType.ORGANIZATION, allowed: ["Example Inc"] }],
            sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, required: [RequestReference.CommonName] }]
          }
        })
      ).rejects.toThrow('To use "Same as common name"');
      expect(mockCertificatePolicyDAL.create).not.toHaveBeenCalled();
    });

    it("refuses a SAN rule that requires and denies the same value", async () => {
      await expect(
        service.createPolicy({
          ...mockActor,
          projectId: "project-123",
          data: {
            ...createData,
            sans: [
              {
                type: CertSubjectAlternativeNameType.DNS_NAME,
                required: [RequestReference.CommonName],
                denied: [RequestReference.CommonName]
              }
            ]
          }
        })
      ).rejects.toThrow("both requires and denies");
      expect(mockCertificatePolicyDAL.create).not.toHaveBeenCalled();
    });

    // Previously tested service-level validations that are now schema-level:
    // - Missing attributes validation (now mandatory in schema)
    // - Missing key usages validation (now mandatory in schema)
    // - Default signature algorithm not in allowed list (now schema-level validation)
    // - Default key algorithm not in allowed list (now schema-level validation)
  });

  describe("custom extension rules", () => {
    const SID_OID = "1.3.6.1.4.1.311.25.2";
    const CUSTOM_OID = "1.3.6.1.4.1.99999.7.1";

    const createWith = (customExtensions: unknown) =>
      service.createPolicy({
        ...mockActor,
        projectId: "project-123",
        data: { name: "ext-policy", customExtensions } as never
      });

    beforeEach(() => {
      mockCertificatePolicyDAL.create.mockResolvedValue(sampleTemplate);
    });

    it("accepts a rule for an unmanaged OID", async () => {
      await expect(createWith([{ oid: CUSTOM_OID, allowed: ["*"] }])).resolves.toBeDefined();
    });

    it("rejects a reserved OID", async () => {
      await expect(createWith([{ oid: "2.5.29.17", allowed: ["*"] }])).rejects.toThrow(
        "standard X.509 extension that Infisical manages"
      );
    });

    it("rejects the UPN otherName OID with a pointer to SANs", async () => {
      await expect(createWith([{ oid: "1.3.6.1.4.1.311.20.2.3", allowed: ["*"] }])).rejects.toThrow(
        "Use a UPN subject alternative name"
      );
    });

    it("rejects duplicate OIDs", async () => {
      await expect(
        createWith([
          { oid: CUSTOM_OID, allowed: ["*"] },
          { oid: CUSTOM_OID, denied: ["x"] }
        ])
      ).rejects.toThrow("Duplicate custom extension rule");
    });

    it("rejects constraining criticality on a preset OID, whose spec fixes it", async () => {
      await expect(createWith([{ oid: SID_OID, allowed: ["*"], critical: "critical" }])).rejects.toThrow(
        "always emitted as non-critical"
      );
    });

    it("rejects an application policies rule entry that holds more than one OID", async () => {
      await expect(
        createWith([{ oid: "1.3.6.1.4.1.311.21.10", allowed: ["1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2"] }])
      ).rejects.toThrow("each entry in an Application policies rule is a single OID");
      await expect(createWith([{ oid: "1.3.6.1.4.1.311.21.10", allowed: ["serverAuth"] }])).rejects.toThrow(
        "'serverAuth', which is not an OID. Each entry in an Application policies rule is a single OID with no spaces, for example 1.3.6.1.5.5.7.3.1."
      );
      await expect(
        createWith([{ oid: "1.3.6.1.4.1.311.21.10", allowed: ["1.3.6.1.5.5.7.3.1", "1.3.6.1.5.5.7.3.2"] }])
      ).resolves.toBeDefined();
    });

    const extensionOnlyPolicy = (value: string) =>
      ({
        id: "p",
        projectId: "project-123",
        name: "p",
        customExtensions: [{ oid: SID_OID, allowed: [value] }]
      }) as never;

    it("resolves declarations through validateRequestAgainstPolicy", () => {
      const result = service.validateRequestAgainstPolicy(
        extensionOnlyPolicy("S-1-5-21-1-2-3-*"),
        {},
        { profileCustomExtensions: [{ oid: SID_OID, value: "S-1-5-21-1-2-3-1103" }] }
      );

      expect(result.isValid).toBe(true);
      expect(result.resolvedCustomExtensions).toHaveLength(1);
      expect(result.resolvedCustomExtensions?.[0].oid).toBe(SID_OID);
    });

    it("rejects a declared value the policy forbids", () => {
      const result = service.validateRequestAgainstPolicy(
        extensionOnlyPolicy("S-1-5-21-1-2-3-*"),
        {},
        { profileCustomExtensions: [{ oid: SID_OID, value: "S-1-5-21-9-9-9-1103" }] }
      );

      expect(result.isValid).toBe(false);
      expect(result.errors.join(" ")).toContain("is not allowed by this policy");
    });
  });

  describe("SAN rules that reference the request common name", () => {
    const sanRulePolicy = (rule: { allowed?: string[]; required?: string[]; denied?: string[] }) =>
      ({
        id: "p",
        projectId: "project-123",
        name: "p",
        sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, ...rule }]
      }) as never;
    const isValid = (policy: never, commonName: string | undefined, sanValue: string) =>
      service.validateRequestAgainstPolicy(policy, { commonName, subjectAlternativeNames: [dns(sanValue)] }).isValid;

    it("requires a DNS SAN equal to the request's common name in any case, and a common name to be present", () => {
      const policy = sanRulePolicy({ required: [RequestReference.CommonName] });

      expect(isValid(policy, "app.example.com", "APP.example.com")).toBe(true);
      expect(isValid(policy, "app.example.com", "other.example.com")).toBe(false);
      expect(isValid(policy, undefined, "app.example.com")).toBe(false);
    });

    it("refuses a SAN equal to the request's common name when the policy denies it", () => {
      const policy = sanRulePolicy({ denied: [RequestReference.CommonName] });

      expect(isValid(policy, "app.example.com", "app.example.com")).toBe(false);
      expect(isValid(policy, "app.example.com", "other.example.com")).toBe(true);
    });

    it("compares a punycode DNS SAN with an internationalized common name in punycode", () => {
      expect(
        isValid(sanRulePolicy({ required: [RequestReference.CommonName] }), "bücher.example", "xn--bcher-kva.example")
      ).toBe(true);
      expect(
        isValid(sanRulePolicy({ allowed: [RequestReference.CommonName] }), "bücher.example", "xn--bcher-kva.example")
      ).toBe(true);
    });

    it("matches an IP address common name by address, not by spelling", () => {
      const policy = {
        id: "p",
        projectId: "project-123",
        name: "p",
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, required: [RequestReference.CommonName] }]
      } as never;

      expect(
        service.validateRequestAgainstPolicy(policy, {
          commonName: "::1",
          subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "0:0:0:0:0:0:0:1" }]
        }).isValid
      ).toBe(true);
    });

    it("matches an allowed common name reference as a whole value, never as a wildcard pattern", () => {
      const policy = sanRulePolicy({ allowed: [RequestReference.CommonName] });

      expect(isValid(policy, "*.example.com", "*.example.com")).toBe(true);
      expect(isValid(policy, "*.example.com", "api.example.com")).toBe(false);
    });

    it("applies the same reference rules when building the SANs for a CSR", () => {
      const sans = (rule: { required?: string[]; denied?: string[] }) => [
        { type: CertSubjectAlternativeNameType.DNS_NAME, ...rule }
      ];
      const request = { commonName: "app.example.com", subjectAlternativeNames: [dns("app.example.com")] };

      expect(buildSubjectAlternativeNamesFromTemplate(request, sans({ required: [RequestReference.CommonName] }))).toBe(
        "app.example.com"
      );
      expect(() =>
        buildSubjectAlternativeNamesFromTemplate(request, sans({ denied: [RequestReference.CommonName] }))
      ).toThrow(BadRequestError);
    });

    it("builds punycode SANs that a Unicode rule or an internationalized common name allows", () => {
      const sans = (rule: { allowed?: string[]; required?: string[]; denied?: string[] }) => [
        { type: CertSubjectAlternativeNameType.DNS_NAME, ...rule }
      ];
      const request = { commonName: "bücher.example", subjectAlternativeNames: [dns("xn--bcher-kva.example")] };

      expect(buildSubjectAlternativeNamesFromTemplate(request, sans({ allowed: ["bücher.example"] }))).toBe(
        "xn--bcher-kva.example"
      );
      expect(buildSubjectAlternativeNamesFromTemplate(request, sans({ allowed: [RequestReference.CommonName] }))).toBe(
        "xn--bcher-kva.example"
      );
    });

    it("builds an IP SAN that the policy check matches under another spelling", () => {
      const ipRule = (rule: { allowed?: string[]; denied?: string[] }) => [
        { type: CertSubjectAlternativeNameType.IP_ADDRESS, ...rule }
      ];
      const request = (value: string) => ({
        subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, value }]
      });

      expect(
        buildSubjectAlternativeNamesFromTemplate(request("010.000.000.001"), ipRule({ allowed: ["10.0.0.1"] }))
      ).toBe("010.000.000.001");
      expect(
        buildSubjectAlternativeNamesFromTemplate(request("2001:db8::5"), ipRule({ allowed: ["2001:db8:*"] }))
      ).toBe("2001:db8::5");
      expect(() =>
        buildSubjectAlternativeNamesFromTemplate(request("fd00::1"), ipRule({ allowed: ["*"], denied: ["fd00:*"] }))
      ).toThrow(BadRequestError);
    });

    it("builds a URI SAN with the policy check's case rules: only the scheme and host ignore case", () => {
      const uriRule = [{ type: CertSubjectAlternativeNameType.URI, denied: ["https://app.example.com/api"] }];
      const request = (value: string) => ({
        subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.URI, value }]
      });

      expect(buildSubjectAlternativeNamesFromTemplate(request("https://app.example.com/API"), uriRule)).toBe(
        "https://app.example.com/API"
      );
      expect(() => buildSubjectAlternativeNamesFromTemplate(request("HTTPS://APP.example.com/api"), uriRule)).toThrow(
        BadRequestError
      );
    });
  });

  describe("wildcard certificates", () => {
    const blockingPolicy = policyWith({
      allowWildcardCertificates: false,
      subject: [{ type: CertSubjectAttributeType.COMMON_NAME, allowed: ["*"] }],
      sans: [
        { type: CertSubjectAlternativeNameType.DNS_NAME, allowed: ["*.example.com"] },
        { type: CertSubjectAlternativeNameType.EMAIL, allowed: ["*"] },
        { type: CertSubjectAlternativeNameType.URI, allowed: ["*"] }
      ]
    });

    it("refuses a wildcard common name, naming it", () => {
      const result = service.validateRequestAgainstPolicy(blockingPolicy, {
        commonName: "*.example.com",
        subjectAlternativeNames: [dns("api.example.com")]
      });

      expect(result.isValid).toBe(false);
      expect(result.errors).toEqual([
        "This policy does not allow wildcard certificates, so the request's common name '*.example.com' cannot contain *."
      ]);
    });

    it("refuses a DNS SAN with * anywhere in it, naming it", () => {
      for (const value of ["*.example.com", "web*.example.com"]) {
        const result = service.validateRequestAgainstPolicy(blockingPolicy, {
          commonName: "api.example.com",
          subjectAlternativeNames: [dns("api.example.com"), dns(value)]
        });

        expect(result.isValid).toBe(false);
        expect(result.errors.join(" ")).toContain(`DNS SAN '${value}'`);
      }
    });

    it("still issues names a wildcard pattern allows", () => {
      expect(
        service.validateRequestAgainstPolicy(blockingPolicy, {
          commonName: "api.example.com",
          subjectAlternativeNames: [dns("api.example.com")]
        }).isValid
      ).toBe(true);
    });

    it("ignores * in SAN types other than DNS", () => {
      expect(
        service.validateRequestAgainstPolicy(blockingPolicy, {
          commonName: "api.example.com",
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.EMAIL, value: "a*b@example.com" },
            { type: CertSubjectAlternativeNameType.URI, value: "spiffe://example.com/*" }
          ]
        }).isValid
      ).toBe(true);
    });

    it("allows wildcard names when the setting is on", () => {
      expect(
        service.validateRequestAgainstPolicy(
          { ...blockingPolicy, allowWildcardCertificates: true },
          { commonName: "*.example.com", subjectAlternativeNames: [dns("*.example.com")] }
        ).isValid
      ).toBe(true);
    });

    it("refuses wildcard names on a policy with no subject or SAN rules", () => {
      const result = service.validateRequestAgainstPolicy(policyWith({ allowWildcardCertificates: false }), {
        commonName: "*.example.com",
        subjectAlternativeNames: [dns("*.other.com")]
      });

      expect(result.isValid).toBe(false);
      expect(result.errors).toEqual([
        "This policy does not allow wildcard certificates, so the request's common name '*.example.com' and DNS SAN '*.other.com' cannot contain *."
      ]);
    });

    it("lists several wildcard DNS SANs under one label", () => {
      const result = service.validateRequestAgainstPolicy(policyWith({ allowWildcardCertificates: false }), {
        subjectAlternativeNames: [dns("*.a.com"), dns("*.b.com")]
      });

      expect(result.errors).toEqual([
        "This policy does not allow wildcard certificates, so the request's DNS SANs '*.a.com', '*.b.com' cannot contain *."
      ]);
    });

    it("refuses non-ASCII names, which can encode to * when signed", () => {
      const result = service.validateRequestAgainstPolicy(policyWith({ allowWildcardCertificates: false }), {
        commonName: "bücher.example.com",
        subjectAlternativeNames: [
          dns("Ī.example.com"),
          { type: CertSubjectAlternativeNameType.EMAIL, value: "ü@a.com" }
        ]
      });

      expect(result.errors).toEqual([
        "This policy does not allow wildcard certificates, so the common name and DNS SANs must use ASCII characters only. Write internationalized names in punycode (xn--): 'bücher.example.com', 'Ī.example.com'."
      ]);
    });

    it("accepts non-ASCII names when wildcards are allowed", () => {
      expect(
        service.validateRequestAgainstPolicy(policyWith({ allowWildcardCertificates: true }), {
          subjectAlternativeNames: [dns("bücher.example.com")]
        }).isValid
      ).toBe(true);
    });
  });

  describe("names as signed", () => {
    const ip = (value: string) => ({ type: CertSubjectAlternativeNameType.IP_ADDRESS, value });

    it("checks a quoted common name in the form it is signed in, naming both forms", () => {
      const result = service.validateRequestAgainstPolicy(
        policyWith({ subject: [{ type: CertSubjectAttributeType.COMMON_NAME, allowed: ["workload-*"] }] }),
        { commonName: 'workload-"admin.example.test"' }
      );

      expect(result.isValid).toBe(false);
      expect(result.errors.join(" ")).toContain(`'workload-"admin.example.test"' (signed as 'admin.example.test')`);
    });

    it("checks a signed subject only as it is, as an imported certificate holds it", () => {
      const policy = policyWith({
        subject: [{ type: CertSubjectAttributeType.ORGANIZATION, allowed: ["Acme*"] }]
      });
      const request = { organization: 'Acme "West" Inc' };

      expect(service.validateRequestAgainstPolicy(policy, request).isValid).toBe(false);
      expect(service.validateRequestAgainstPolicy(policy, request, { isSubjectSigned: true }).isValid).toBe(true);
    });

    it("checks a common name trimmed, as AD CS signs it", () => {
      const result = service.validateRequestAgainstPolicy(
        policyWith({ subject: [{ type: CertSubjectAttributeType.COMMON_NAME, allowed: ["*"], denied: ["admin"] }] }),
        { commonName: "admin " }
      );

      expect(result.isValid).toBe(false);
      expect(result.errors).toEqual([
        "common_name value 'admin ' (signed as 'admin') is denied by the policy. Denied values: 'admin'"
      ]);
    });

    it("requires every signed form of a value to match a required pattern", () => {
      const result = service.validateRequestAgainstPolicy(
        policyWith({ subject: [{ type: CertSubjectAttributeType.COMMON_NAME, required: ["workload-*"] }] }),
        { commonName: 'workload-"admin.example.test"' }
      );

      expect(result.errors.join(" ")).toContain(
        "(signed as 'admin.example.test') does not match any required patterns"
      );
    });

    it("still accepts ordinary values unchanged by signing", () => {
      expect(
        service.validateRequestAgainstPolicy(
          policyWith({ subject: [{ type: CertSubjectAttributeType.COMMON_NAME, allowed: ["Acme, Inc."] }] }),
          { commonName: "Acme, Inc." }
        ).isValid
      ).toBe(true);
    });

    it("checks every common name a CSR encodes, not only the first", () => {
      const result = service.validateRequestAgainstPolicy(
        policyWith({ subject: [{ type: CertSubjectAttributeType.COMMON_NAME, allowed: ["api.example.com"] }] }),
        { commonName: "api.example.com" },
        {
          encodedNames: {
            subjectAttributes: [
              { type: CertSubjectAttributeType.COMMON_NAME, value: "api.example.com" },
              { type: CertSubjectAttributeType.COMMON_NAME, value: "admin.example.com" }
            ],
            subjectAlternativeNames: []
          }
        }
      );

      expect(result.isValid).toBe(false);
      expect(result.errors.join(" ")).toContain("admin.example.com");
    });

    it("refuses an encoded attribute the policy has no rule for", () => {
      const result = service.validateRequestAgainstPolicy(
        policyWith({ subject: [{ type: CertSubjectAttributeType.COMMON_NAME, allowed: ["*"] }] }),
        { commonName: "api.example.com" },
        {
          encodedNames: {
            subjectAttributes: [
              { type: CertSubjectAttributeType.COMMON_NAME, value: "api.example.com" },
              { type: CertSubjectAttributeType.ORGANIZATIONAL_UNIT, value: "Ops" },
              { type: CertSubjectAttributeType.ORGANIZATIONAL_UNIT, value: "Admins" }
            ],
            subjectAlternativeNames: []
          }
        }
      );

      expect(result.isValid).toBe(false);
      expect(result.errors.join(" ")).toContain("organizational_unit");
    });

    it("checks a CSR SAN under its encoded type as well as its inferred one", () => {
      const result = service.validateRequestAgainstPolicy(
        policyWith({ sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, allowed: ["*"] }] }),
        { subjectAlternativeNames: [dns("10.0.0.1")] },
        { encodedNames: { subjectAttributes: [], subjectAlternativeNames: [dns("10.0.0.1"), ip("10.0.0.1")] } }
      );

      expect(result.isValid).toBe(false);
      expect(result.errors.join(" ")).toContain("ip_address");
    });

    it("refuses a wildcard in a second encoded common name", () => {
      const result = service.validateRequestAgainstPolicy(
        policyWith({ allowWildcardCertificates: false }),
        { commonName: "api.example.com" },
        {
          encodedNames: {
            subjectAttributes: [
              { type: CertSubjectAttributeType.COMMON_NAME, value: "api.example.com" },
              { type: CertSubjectAttributeType.COMMON_NAME, value: "*.example.com" }
            ],
            subjectAlternativeNames: []
          }
        }
      );

      expect(result.errors).toEqual([
        "This policy does not allow wildcard certificates, so the request's common name '*.example.com' cannot contain *."
      ]);
    });

    it("checks a required domain component sequence in the form it is signed in", () => {
      const result = service.validateRequestAgainstPolicy(
        policyWith({ subject: [{ type: CertSubjectAttributeType.DOMAIN_COMPONENT, required: ["a\\b,com"] }] }),
        { domainComponents: ["a\\b", "com"] }
      );

      expect(result.errors).toEqual([expect.stringContaining("Domain components 'DC=ab,DC=com' do not match")]);
    });

    it("matches punycode domain components against a Unicode sequence", () => {
      const policy = policyWith({
        subject: [{ type: CertSubjectAttributeType.DOMAIN_COMPONENT, denied: ["bücher,example"] }]
      });

      expect(
        service.validateRequestAgainstPolicy(policy, { domainComponents: ["xn--bcher-kva", "example"] }).isValid
      ).toBe(false);
    });

    it("matches punycode names against a Unicode SAN pattern", () => {
      const policy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, allowed: ["*.bücher.example"] }]
      });

      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [dns("www.xn--bcher-kva.example")] })
          .isValid
      ).toBe(true);
      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [dns("www.other.example")] }).isValid
      ).toBe(false);
    });

    it("matches a Unicode label holding a wildcard against the name's Unicode spelling", () => {
      const isAllowed = (sanValue: string) =>
        service.validateRequestAgainstPolicy(
          policyWith({ sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, allowed: ["bücher*.example"] }] }),
          { subjectAlternativeNames: [dns(sanValue)] }
        ).isValid;

      expect(isAllowed("xn--bcher-shop-9db.example")).toBe(true);
      expect(isAllowed("xn--bcherabc-3ya.example")).toBe(false);
    });

    it("spells a Unicode wildcard pattern the way requests are converted", () => {
      const isDenied = (pattern: string, sanValue: string) =>
        !service.validateRequestAgainstPolicy(
          policyWith({
            sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, allowed: ["*"], denied: [pattern] }]
          }),
          { subjectAlternativeNames: [dns(sanValue)] }
        ).isValid;

      expect(isDenied("*\u3002example.com", "a.example.com")).toBe(true);
      expect(isDenied("*\uff0eexample.com", "a.example.com")).toBe(true);
      expect(isDenied("x*e\u0301.example", "xn--xab-dma.example")).toBe(true);
      expect(isDenied("b\u00fccher*.\uff11\uff12\uff13", "xn--bcher-shop-9db.123")).toBe(true);
      expect(isDenied("*\u3002example.com", "a.other.com")).toBe(false);
    });

    it("matches a domain component against a Unicode pattern holding a wildcard", () => {
      const policy = policyWith({
        subject: [{ type: CertSubjectAttributeType.DOMAIN_COMPONENT, denied: ["bücher*,example"] }]
      });

      expect(
        service.validateRequestAgainstPolicy(policy, { domainComponents: ["xn--bcher-shop-9db", "example"] }).isValid
      ).toBe(false);
    });

    it("matches a URI pattern with a Unicode wildcard label and a Unicode path", () => {
      const policy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.URI, denied: ["https://bücher*.example/bücher"] }]
      });

      expect(
        service.validateRequestAgainstPolicy(policy, {
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.URI, value: "https://xn--bcher-shop-9db.example/b%C3%BCcher" }
          ]
        }).isValid
      ).toBe(false);
    });

    it("matches a Unicode URI pattern whose host can't be located against the URI's Unicode form", () => {
      const isDenied = (pattern: string, sanValue: string) =>
        !service.validateRequestAgainstPolicy(
          policyWith({ sans: [{ type: CertSubjectAlternativeNameType.URI, allowed: ["*"], denied: [pattern] }] }),
          { subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.URI, value: sanValue }] }
        ).isValid;

      expect(isDenied("*://bücher.example/*", "https://xn--bcher-kva.example/manual")).toBe(true);
      expect(isDenied("http*://bücher.example/*", "https://xn--bcher-kva.example/manual")).toBe(true);
      expect(isDenied("*bücher.example/*", "https://xn--bcher-kva.example/manual")).toBe(true);
      expect(isDenied("*://bücher.ex*manual", "https://xn--bcher-kva.example/manual")).toBe(true);
      expect(isDenied("*://bücher.example/b%C3%BCcher", "https://xn--bcher-kva.example/b%C3%BCcher")).toBe(true);
      expect(isDenied("*://bücher.example/*", "https://example.com/manual")).toBe(false);
    });

    it("matches a Unicode URI pattern whose host can't be located whatever the case of the host and percent-escapes", () => {
      const isDenied = (sanValue: string) =>
        !service.validateRequestAgainstPolicy(
          policyWith({
            sans: [{ type: CertSubjectAlternativeNameType.URI, allowed: ["*"], denied: ["*://bücher.example/*"] }]
          }),
          { subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.URI, value: sanValue }] }
        ).isValid;

      expect(isDenied("https://XN--BCHER-KVA.example/manual")).toBe(true);
      expect(isDenied("https://xn--bcher-kva.EXAMPLE/manual")).toBe(true);
      expect(isDenied("https://xn--bcher-kva.example/%c3%a9")).toBe(true);
    });

    it("matches a URI's Unicode form only when it converts back to the URI as requested", () => {
      const isAllowed = (sanValue: string) =>
        service.validateRequestAgainstPolicy(
          policyWith({ sans: [{ type: CertSubjectAlternativeNameType.URI, allowed: ["*://bücher.example/bücher"] }] }),
          { subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.URI, value: sanValue }] }
        ).isValid;

      expect(isAllowed("https://xn--bcher-kva.example/b%C3%BCcher")).toBe(true);
      expect(isAllowed("https://xn--bcher-kva.example/b%c3%bccher")).toBe(true);
      expect(isAllowed("https://b%C3%BCcher.example/b%C3%BCcher")).toBe(false);
    });

    it("matches a literal IP rule against every spelling of the address", () => {
      const policy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["*"], denied: ["2001:db8::1"] }]
      });

      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("2001:0db8:0:0::1")] }).isValid
      ).toBe(false);
      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("2001:db8::2")] }).isValid
      ).toBe(true);
    });

    it("reads an IPv6 address with an IPv4 tail as the address it spells", () => {
      const policy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["*"], denied: ["2001:db8::6300:1"] }]
      });

      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("2001:db8::99.0.0.1")] }).isValid
      ).toBe(false);
      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("2001:db8::99")] }).isValid
      ).toBe(true);
    });

    it("matches an IPv6 rule written with an IPv4 tail against the same address", () => {
      const policy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["*"], denied: ["::ffff:192.0.2.1"] }]
      });

      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("::ffff:c000:201")] }).isValid
      ).toBe(false);
    });

    it("keeps a wildcard inside an IPv6 group as written", () => {
      const policy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["*"], denied: ["2001:db8::1*"] }]
      });

      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("2001:db8:0:0:0:0:0:1a")] }).isValid
      ).toBe(false);
    });

    it("matches wildcard IP rules written with leading zeros or written-out zero groups", () => {
      const policy = policyWith({
        sans: [
          {
            type: CertSubjectAlternativeNameType.IP_ADDRESS,
            allowed: ["*"],
            denied: ["010.0.0.*", "2001:0db8:*", "fd00:0:0:0:*"]
          }
        ]
      });

      for (const value of ["10.0.0.1", "2001:db8::1", "fd00::5"]) {
        expect(
          service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip(value)] }).isValid,
          value
        ).toBe(false);
      }
      expect(service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("fd00:1::5")] }).isValid).toBe(
        true
      );
    });

    it("allows an address under a wildcard rule that spells out its zero groups", () => {
      const policy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["2001:db8:0:0:*"] }]
      });

      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("2001:db8::1")] }).isValid
      ).toBe(true);
      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("2001:db8:1::1")] }).isValid
      ).toBe(false);
    });

    it("keeps a wildcard inside an IPv6 group from matching the compressed zeros", () => {
      const policy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["*"], denied: ["2001:db8:1*"] }]
      });

      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("2001:db8::1")] }).isValid
      ).toBe(true);
      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("2001:db8:1::1")] }).isValid
      ).toBe(false);
    });

    it("refuses an IP SAN under a stored CIDR rule without failing", () => {
      const policy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["10.0.0.0/8", "2001:db8::/32"] }]
      });

      for (const value of ["10.0.0.1", "2001:db8::1"]) {
        expect(
          service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip(value)] }).isValid,
          value
        ).toBe(false);
      }
    });

    it("matches IPv4 rules against zero-padded spellings of the address", () => {
      const policy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["*"], denied: ["10.0.0.1", "192.168.1.*"] }]
      });

      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("010.000.000.001")] }).isValid
      ).toBe(false);
      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("192.168.001.005")] }).isValid
      ).toBe(false);
      expect(service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("10.0.0.10")] }).isValid).toBe(
        true
      );
    });

    it("matches IPv6 wildcard rules against addresses in their range", () => {
      const denyPolicy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["*"], denied: ["fd00:*"] }]
      });
      expect(
        service.validateRequestAgainstPolicy(denyPolicy, { subjectAlternativeNames: [ip("fd00::1")] }).isValid
      ).toBe(false);
      expect(
        service.validateRequestAgainstPolicy(denyPolicy, { subjectAlternativeNames: [ip("2001:db8::1")] }).isValid
      ).toBe(true);

      const allowPolicy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["2001:db8:*"] }]
      });
      expect(
        service.validateRequestAgainstPolicy(allowPolicy, { subjectAlternativeNames: [ip("2001:db8::5")] }).isValid
      ).toBe(true);
      expect(
        service.validateRequestAgainstPolicy(allowPolicy, { subjectAlternativeNames: [ip("2001:db9::5")] }).isValid
      ).toBe(false);
    });

    it("matches a value that isn't an address against the wildcard rule as written", () => {
      const policy = policyWith({
        sans: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, allowed: ["*"], denied: ["fe80:0000::*"] }]
      });
      expect(
        service.validateRequestAgainstPolicy(policy, { subjectAlternativeNames: [ip("fe80:0000::1%eth0")] }).isValid
      ).toBe(false);
    });

    it("reports a domain component violation once when the signed form differs", () => {
      const result = service.validateRequestAgainstPolicy(
        policyWith({ subject: [{ type: CertSubjectAttributeType.DOMAIN_COMPONENT, allowed: ["example,com"] }] }),
        { domainComponents: ["a\\b", "com"] }
      );

      expect(result.errors).toHaveLength(1);
    });

    it("trims only the common name, which is the only value a CA trims", () => {
      const policy = policyWith({
        subject: [{ type: CertSubjectAttributeType.ORGANIZATION, allowed: ["*"], denied: ["Acme"] }]
      });

      expect(service.validateRequestAgainstPolicy(policy, { organization: '"Acme "' }).isValid).toBe(true);
    });
  });

  describe("partial requests without a common name", () => {
    const sameAsCommonNamePolicy: TCertificatePolicy = {
      ...sampleTemplate,
      subject: [{ type: CertSubjectAttributeType.COMMON_NAME, allowed: ["*"] }],
      sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, allowed: [RequestReference.CommonName] }]
    };

    it("leaves a 'Same as common name' allowed rule to issuance when skipping required values", () => {
      expect(
        service.validateRequestAgainstPolicy(
          sameAsCommonNamePolicy,
          { subjectAlternativeNames: [dns("api.example.com")] },
          { skipRequired: true }
        ).isValid
      ).toBe(true);
    });

    it("still refuses the SAN for a full request without a common name", () => {
      expect(
        service.validateRequestAgainstPolicy(sameAsCommonNamePolicy, {
          subjectAlternativeNames: [dns("api.example.com")]
        }).isValid
      ).toBe(false);
    });

    it("still refuses a wildcard default SAN when wildcards are blocked", () => {
      expect(
        service.validateRequestAgainstPolicy(
          { ...sameAsCommonNamePolicy, allowWildcardCertificates: false },
          { subjectAlternativeNames: [dns("*.example.com")] },
          { skipRequired: true }
        ).isValid
      ).toBe(false);
    });
  });

  describe("updatePolicy", () => {
    it("should update policy with valid data", async () => {
      const updateData = { name: "updated-template-name" };
      const updatedTemplate = { ...sampleTemplate, ...updateData };

      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.updateById.mockResolvedValue(updatedTemplate);

      const result = await service.updatePolicy({
        ...mockActor,
        policyId: "policy-123",
        data: updateData
      });

      expect(mockCertificatePolicyDAL.findById).toHaveBeenCalledWith("policy-123");
      expect(mockCertificatePolicyDAL.updateById).toHaveBeenCalledWith(
        "policy-123",
        {
          ...updateData,
          name: expect.any(String)
        },
        "tx"
      );
      expect(result).toEqual(updatedTemplate);
    });

    it("keeps a long mixed-case name within the 255-character column, without a trailing hyphen", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.updateById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.findByNameAndProjectId.mockResolvedValue(null);

      await service.updatePolicy({ ...mockActor, policyId: "policy-123", data: { name: `x${"aB".repeat(127)}` } });

      const storedName = mockCertificatePolicyDAL.updateById.mock.calls[0][1].name as string;
      expect(storedName.length).toBeLessThanOrEqual(255);
      expect(storedName.endsWith("-")).toBe(false);
    });

    it("keeps the collision suffix within 255 characters and avoids a double hyphen", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.updateById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.findByNameAndProjectId
        .mockResolvedValueOnce({ ...sampleTemplate, id: "other-policy" })
        .mockResolvedValueOnce(null);

      const name = `${"a".repeat(245)}-${"b".repeat(9)}`;
      await service.updatePolicy({ ...mockActor, policyId: "policy-123", data: { name } });

      const storedName = mockCertificatePolicyDAL.updateById.mock.calls[0][1].name as string;
      expect(storedName.length).toBeLessThanOrEqual(255);
      expect(storedName).not.toContain("--");
      expect(storedName.startsWith(`${"a".repeat(245)}-`)).toBe(true);
    });

    it("refuses custom extension rules that leave out the extensions a Microsoft Autoenrollment profile on the policy adds", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.getProfilesUsingPolicy.mockResolvedValue([]);
      mockCertificatePolicyDAL.findMicrosoftAutoenrollmentProfiles.mockResolvedValue([
        { profileName: "windows-computers", applicationName: "fleet" }
      ]);

      await expect(
        service.updatePolicy({
          ...mockActor,
          policyId: "policy-123",
          data: { customExtensions: [{ oid: "1.3.6.1.4.1.311.25.2", allowed: ["*"] }] }
        })
      ).rejects.toThrow("Allow 1.3.6.1.4.1.311.21.7 in the policy's custom extension rules");
      expect(mockCertificatePolicyDAL.lockById).toHaveBeenCalledWith("policy-123", "tx");
      expect(mockCertificatePolicyDAL.findMicrosoftAutoenrollmentProfiles).toHaveBeenCalledWith("policy-123", "tx");
      expect(mockCertificatePolicyDAL.updateById).not.toHaveBeenCalled();
    });

    it("refuses removing the key algorithm a Microsoft Autoenrollment profile on the policy asks Windows for", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.getProfilesUsingPolicy.mockResolvedValue([]);
      mockCertificatePolicyDAL.findMicrosoftAutoenrollmentProfiles.mockResolvedValue([
        { profileName: "windows-computers", profileDefaults: null, applicationName: "fleet" }
      ]);

      await expect(
        service.updatePolicy({
          ...mockActor,
          policyId: "policy-123",
          data: { algorithms: { keyAlgorithm: ["RSA-4096"] } }
        })
      ).rejects.toThrow(
        /'windows-computers' uses this policy with Microsoft Autoenrollment in Application 'fleet'.*no default key algorithm/
      );
      expect(mockCertificatePolicyDAL.lockById).toHaveBeenCalledWith("policy-123", "tx");
      expect(mockCertificatePolicyDAL.updateById).not.toHaveBeenCalled();
    });

    it("refuses a signature-only edit that drops the algorithm a Microsoft Autoenrollment profile has Windows sign with", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.getProfilesUsingPolicy.mockResolvedValue([]);
      mockCertificatePolicyDAL.findMicrosoftAutoenrollmentProfiles.mockResolvedValue([
        {
          profileName: "windows-computers",
          profileDefaults: { keyAlgorithm: "RSA_2048", signatureAlgorithm: "RSA-SHA384" },
          applicationName: "fleet"
        }
      ]);

      await expect(
        service.updatePolicy({
          ...mockActor,
          policyId: "policy-123",
          data: { algorithms: { signature: ["SHA256-RSA"] } }
        })
      ).rejects.toThrow(/asks Windows to sign its requests with RSA-SHA384/);
      expect(mockCertificatePolicyDAL.updateById).not.toHaveBeenCalled();
    });

    it("lets a policy restrict custom extensions when no Microsoft Autoenrollment profile uses it", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.getProfilesUsingPolicy.mockResolvedValue([]);
      mockCertificatePolicyDAL.findMicrosoftAutoenrollmentProfiles.mockResolvedValue([]);
      mockCertificatePolicyDAL.updateById.mockResolvedValue(sampleTemplate);

      await service.updatePolicy({
        ...mockActor,
        policyId: "policy-123",
        data: { customExtensions: [{ oid: "1.2.3.4", allowed: ["*"] }] }
      });

      expect(mockCertificatePolicyDAL.updateById).toHaveBeenCalled();
    });

    it("should throw NotFoundError when template does not exist", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(null);

      await expect(
        service.updatePolicy({
          ...mockActor,
          policyId: "nonexistent-policy",
          data: { name: "updated-name" }
        })
      ).rejects.toThrow(NotFoundError);
    });

    it("refuses a SAN rule change that leaves a bound profile's common name default without a matching rule", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.getProfilesUsingPolicy.mockResolvedValue([
        {
          id: "profile-1",
          slug: "web-servers",
          defaults: {
            subjectAltNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: RequestReference.CommonName }]
          }
        }
      ]);

      await expect(
        service.updatePolicy({
          ...mockActor,
          policyId: "policy-123",
          data: { sans: [{ type: CertSubjectAlternativeNameType.EMAIL, allowed: ["*@example.com"] }] }
        })
      ).rejects.toThrow("Certificate profile 'web-servers' uses this policy and would no longer be valid.");
      expect(mockCertificatePolicyDAL.updateById).not.toHaveBeenCalled();
    });

    it("accepts turning off the subject restriction while a SAN rule uses the common name", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue({
        ...sampleTemplate,
        subject: [{ type: CertSubjectAttributeType.ORGANIZATION, allowed: ["Example Inc"] }],
        sans: [{ type: CertSubjectAlternativeNameType.DNS_NAME, required: [RequestReference.CommonName] }]
      });
      mockCertificatePolicyDAL.getProfilesUsingPolicy.mockResolvedValue([]);
      mockCertificatePolicyDAL.updateById.mockResolvedValue(sampleTemplate);

      await service.updatePolicy({ ...mockActor, policyId: "policy-123", data: { subject: null } });

      expect(mockCertificatePolicyDAL.updateById).toHaveBeenCalled();
    });
  });

  describe("getPolicyById", () => {
    it("should return template when found", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);

      const result = await service.getPolicyById({
        ...mockActor,
        policyId: "policy-123"
      });

      expect(mockCertificatePolicyDAL.findById).toHaveBeenCalledWith("policy-123");
      expect(result).toEqual(sampleTemplate);
    });

    it("should throw NotFoundError when template does not exist", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(null);

      await expect(
        service.getPolicyById({
          ...mockActor,
          policyId: "nonexistent-policy"
        })
      ).rejects.toThrow(NotFoundError);
    });

    it("answers a policy in another organization with the same 404 as a missing one, before the permission check", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockProjectDAL.findById.mockResolvedValue({ id: "project-123", orgId: "other-org" });

      const notFound =
        "Certificate policy with ID 'policy-123' not found. List your organization's certificate policies with GET /api/v1/cert-manager/certificate-policies to find the right ID.";

      await expect(service.getPolicyById({ ...mockActor, policyId: "policy-123" })).rejects.toThrow(notFound);
      await expect(
        service.updatePolicy({ ...mockActor, policyId: "policy-123", data: { description: "x" } })
      ).rejects.toThrow(notFound);
      await expect(service.deletePolicy({ ...mockActor, policyId: "policy-123" })).rejects.toThrow(notFound);
      expect(mockProjectPermissionService.getProjectPermission).not.toHaveBeenCalled();
      expect(mockCertManagerDomain.getApplicationPermission).not.toHaveBeenCalled();
    });
  });

  describe("listPolicies", () => {
    it("should return policies list with pagination", async () => {
      const policies = [sampleTemplate];
      const totalCount = 1;

      mockCertificatePolicyDAL.findByProjectId.mockResolvedValue(policies);
      mockCertificatePolicyDAL.countByProjectId.mockResolvedValue(totalCount);

      const result = await service.listPolicies({
        ...mockActor,
        projectId: "project-123",
        offset: 0,
        limit: 20
      });

      expect(mockCertificatePolicyDAL.findByProjectId).toHaveBeenCalledWith(
        "project-123",
        {
          offset: 0,
          limit: 20,
          search: undefined
        },
        { allowRules: [], forbidRules: [] }
      );
      expect(mockCertificatePolicyDAL.countByProjectId).toHaveBeenCalledWith(
        "project-123",
        {
          search: undefined
        },
        { allowRules: [], forbidRules: [] }
      );
      expect(result).toEqual({ policies, totalCount });
    });

    it("should handle search parameter", async () => {
      const templates = [sampleTemplate];
      const totalCount = 1;

      mockCertificatePolicyDAL.findByProjectId.mockResolvedValue(templates);
      mockCertificatePolicyDAL.countByProjectId.mockResolvedValue(totalCount);

      await service.listPolicies({
        ...mockActor,
        projectId: "project-123",
        search: "web server"
      });

      expect(mockCertificatePolicyDAL.findByProjectId).toHaveBeenCalledWith(
        "project-123",
        {
          offset: 0,
          limit: 20,
          search: "web server"
        },
        { allowRules: [], forbidRules: [] }
      );
      expect(mockCertificatePolicyDAL.countByProjectId).toHaveBeenCalledWith(
        "project-123",
        {
          search: "web server"
        },
        { allowRules: [], forbidRules: [] }
      );
    });
  });

  describe("a caller without the item role", () => {
    beforeEach(() => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockPkiResourcePermissionService.getResourcePermission.mockResolvedValue({
        can: () => false,
        assert: ({ action, subject }: { action: string; subject: string }) => {
          throw new PermissionDeniedError({ denial: { action, subject, matchedRules: [] } });
        }
      });
    });

    it("names the policy when refusing an edit", async () => {
      await expect(
        service.updatePolicy({ ...mockActor, policyId: "policy-123", data: { description: "changed" } })
      ).rejects.toThrow(`on certificate policy '${sampleTemplate.name}' to change it`);
      expect(mockCertificatePolicyDAL.updateById).not.toHaveBeenCalled();
    });

    it("names the policy when refusing a delete", async () => {
      await expect(service.deletePolicy({ ...mockActor, policyId: "policy-123" })).rejects.toThrow(
        `on certificate policy '${sampleTemplate.name}' to delete it`
      );
      expect(mockCertificatePolicyDAL.deleteById).not.toHaveBeenCalled();
    });
  });

  describe("deletePolicy", () => {
    it("should delete policy when not in use", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.isPolicyInUse.mockResolvedValue(false);
      mockCertificatePolicyDAL.deleteById.mockResolvedValue(sampleTemplate);

      const result = await service.deletePolicy({
        ...mockActor,
        policyId: "policy-123"
      });

      expect(mockCertificatePolicyDAL.findById).toHaveBeenCalledWith("policy-123");
      expect(mockCertificatePolicyDAL.isPolicyInUse).toHaveBeenCalledWith("policy-123");
      expect(mockCertificatePolicyDAL.deleteById).toHaveBeenCalledWith("policy-123", expect.anything());
      expect(result).toEqual(sampleTemplate);
    });

    it("should throw NotFoundError when policy does not exist", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(null);

      await expect(
        service.deletePolicy({
          ...mockActor,
          policyId: "nonexistent-policy"
        })
      ).rejects.toThrow(NotFoundError);
    });

    it("should throw ForbiddenRequestError when policy is in use", async () => {
      const mockProfiles = [
        { id: "profile-1", slug: "web-server-profile", description: "Web server certificate profile" },
        { id: "profile-2", slug: "api-gateway-profile", description: "API gateway certificate profile" }
      ];

      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
      mockCertificatePolicyDAL.isPolicyInUse.mockResolvedValue(true);
      mockCertificatePolicyDAL.getProfilesUsingPolicy.mockResolvedValue(mockProfiles);

      await expect(
        service.deletePolicy({
          ...mockActor,
          policyId: "policy-123"
        })
      ).rejects.toThrow(ForbiddenRequestError);

      expect(mockCertificatePolicyDAL.getProfilesUsingPolicy).toHaveBeenCalledWith("policy-123");
      expect(mockCertificatePolicyDAL.deleteById).not.toHaveBeenCalled();
    });
  });

  describe("validateCertificateRequest", () => {
    const validRequest: TCertificateRequest = {
      commonName: "api.example.com",
      organization: "Example Inc",
      keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
      extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
      subjectAlternativeNames: [
        { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" },
        { type: CertSubjectAlternativeNameType.EMAIL, value: "admin@example.com" }
      ],
      validity: { ttl: "30d" },
      signatureAlgorithm: "RSA-SHA256",
      keyAlgorithm: "RSA_2048"
    };

    beforeEach(() => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(sampleTemplate);
    });

    it("should validate valid certificate request", async () => {
      const result = await service.validateCertificateRequest("template-123", validRequest);

      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
      expect(result.warnings).toHaveLength(0);
    });

    it("should throw NotFoundError when template does not exist", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(null);

      await expect(service.validateCertificateRequest("nonexistent-policy", validRequest)).rejects.toThrow(
        NotFoundError
      );
    });

    it("should validate allowed attribute values against pattern", async () => {
      const result = await service.validateCertificateRequest("policy-123", validRequest);

      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it("should detect attribute values that don't match allowed patterns", async () => {
      const invalidRequest = { ...validRequest, commonName: "forbidden.com" };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "common_name value 'forbidden.com' does not match allowed patterns: '*.example.com', 'example.com'"
      );
    });

    it("should detect denied attribute values", async () => {
      const templateWithDeny = {
        ...sampleTemplate,
        subject: [
          ...sampleTemplate.subject!,
          {
            type: CertSubjectAttributeType.ORGANIZATION,
            denied: ["Forbidden Corp"]
          }
        ]
      };

      mockCertificatePolicyDAL.findById.mockResolvedValue(templateWithDeny);

      const invalidRequest = { ...validRequest, organization: "Forbidden Corp" };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "organization value 'Forbidden Corp' is denied by the policy. Denied values: 'Forbidden Corp'"
      );
    });

    it("should treat an empty subject policy as nothing allowed (reject request subject attributes)", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue({ ...sampleTemplate, subject: [] });

      const result = await service.validateCertificateRequest("template-123", validRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "Subject attribute common_name is not allowed by the policy. The policy allows no subject attributes"
      );
    });

    it("should treat an undefined subject policy as allow all (no subject constraint)", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue({ ...sampleTemplate, subject: undefined });

      const result = await service.validateCertificateRequest("template-123", validRequest);

      expect(result.isValid).toBe(true);
    });

    it("should treat an empty SAN policy as nothing allowed (reject request SANs)", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue({ ...sampleTemplate, sans: [] });

      const result = await service.validateCertificateRequest("template-123", validRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain("SAN type dns_name is not allowed by the policy. The policy allows no SAN types");
    });

    it("should treat an undefined SAN policy as allow all (no SAN constraint)", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue({ ...sampleTemplate, sans: undefined });

      const result = await service.validateCertificateRequest("template-123", validRequest);

      expect(result.isValid).toBe(true);
    });

    it("should reject domain components when an empty subject policy is defined", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue({ ...sampleTemplate, subject: [] });

      const result = await service.validateCertificateRequest("template-123", {
        ...validRequest,
        domainComponents: ["example"]
      });

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "Subject attribute domain_component is not allowed by the policy. The policy allows no subject attributes"
      );
    });

    it("should detect missing required key usages", async () => {
      const invalidRequest = { ...validRequest, keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE] };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "The request is missing the required key usages: key_encipherment. Add them to the request's key usages"
      );
    });

    it("should detect invalid key usages", async () => {
      const invalidRequest = {
        ...validRequest,
        keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT, "invalid_usage"] as any
      };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "The request includes key usages the policy does not allow: invalid_usage. Allowed key usages: digital_signature, key_encipherment, data_encipherment"
      );
    });

    it("should detect missing required extended key usages", async () => {
      const invalidRequest = { ...validRequest, extendedKeyUsages: [] };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "The request is missing the required extended key usages: server_auth. Add them to the request's extended key usages"
      );
    });

    it("should detect invalid extended key usages", async () => {
      const invalidRequest = {
        ...validRequest,
        extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH, "invalid_eku"] as any
      };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "The request includes extended key usages the policy does not allow: invalid_eku. Allowed extended key usages: server_auth, client_auth"
      );
    });

    it("should detect missing required SAN entries", async () => {
      const invalidRequest = {
        ...validRequest,
        subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" }]
      };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "The request has no email SAN matching the required pattern 'admin@example.com'. Add one to the request"
      );
    });

    it("should validate SAN values against allowed patterns", async () => {
      const invalidRequest: TCertificateRequest = {
        ...validRequest,
        subjectAlternativeNames: [
          { type: CertSubjectAlternativeNameType.DNS_NAME, value: "forbidden.com" },
          { type: CertSubjectAlternativeNameType.EMAIL, value: "admin@example.com" }
        ]
      };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "dns_name SAN value 'forbidden.com' does not match allowed patterns: 'api.example.com', '*.example.com', '*.api.example.com'"
      );
    });

    it("should list the allowed patterns once for several disallowed SANs of one type", async () => {
      const invalidRequest: TCertificateRequest = {
        ...validRequest,
        subjectAlternativeNames: [
          { type: CertSubjectAlternativeNameType.DNS_NAME, value: "forbidden.com" },
          { type: CertSubjectAlternativeNameType.DNS_NAME, value: "other.org" },
          { type: CertSubjectAlternativeNameType.EMAIL, value: "admin@example.com" }
        ]
      };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "dns_name SAN values 'forbidden.com', 'other.org' do not match allowed patterns: 'api.example.com', '*.example.com', '*.api.example.com'"
      );
      expect(result.errors.filter((error) => error.startsWith("dns_name SAN"))).toHaveLength(1);
    });

    it("should detect denied SAN values", async () => {
      const templateWithDenySan = {
        ...sampleTemplate,
        sans: [
          ...sampleTemplate.sans!,
          {
            type: CertSubjectAlternativeNameType.EMAIL,
            denied: ["forbidden@example.com"]
          }
        ]
      };

      mockCertificatePolicyDAL.findById.mockResolvedValue(templateWithDenySan);

      const invalidRequest: TCertificateRequest = {
        ...validRequest,
        subjectAlternativeNames: [
          { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" },
          { type: CertSubjectAlternativeNameType.EMAIL, value: "forbidden@example.com" }
        ]
      };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "email SAN 'forbidden@example.com' matches the denied pattern 'forbidden@example.com'. Remove it from the request, or from the profile's default SANs if a default added it"
      );
    });

    it("should detect invalid signature algorithm", async () => {
      const invalidRequest = { ...validRequest, signatureAlgorithm: "MD5-RSA" };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "Signature algorithm 'MD5-RSA' is not allowed by the policy. Allowed signature algorithms: RSA-SHA256, ECDSA-SHA256"
      );
    });

    it("should detect invalid key algorithm", async () => {
      const invalidRequest = { ...validRequest, keyAlgorithm: "RSA-1024" };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "Key algorithm 'RSA-1024' is not allowed by the policy. Allowed key algorithms: RSA_2048, RSA_4096, EC_prime256v1"
      );
    });

    it("should detect TTL exceeding maximum duration", async () => {
      const invalidRequest = { ...validRequest, validity: { ttl: "180d" } };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "Requested validity '180d' exceeds the policy's maximum of '90d'. Request a TTL of 90d or less"
      );
      expect(result.ttlExceedsMax).toBe(true);

      const withinMax = await service.validateCertificateRequest("template-123", validRequest);
      expect(withinMax.ttlExceedsMax).toBe(false);
    });

    it("should detect TTL exceeding maximum duration", async () => {
      const templateWithMaxDuration = {
        ...sampleTemplate,
        validity: {
          max: "90d"
        }
      };

      mockCertificatePolicyDAL.findById.mockResolvedValue(templateWithMaxDuration);

      const invalidRequest = { ...validRequest, validity: { ttl: "100d" } };

      const result = await service.validateCertificateRequest("template-123", invalidRequest);

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "Requested validity '100d' exceeds the policy's maximum of '90d'. Request a TTL of 90d or less"
      );
    });

    it("should handle various TTL formats", async () => {
      const testCases = [
        { ttl: "24h", shouldBeValid: true },
        { ttl: "30d", shouldBeValid: true },
        { ttl: "90d", shouldBeValid: true },
        { ttl: "3m", shouldBeValid: true },
        { ttl: "1y", shouldBeValid: false },
        { ttl: "invalid", shouldThrow: true }
      ];

      await Promise.all(
        testCases.map(async (testCase) => {
          const request = { ...validRequest, validity: { ttl: testCase.ttl } };

          if (testCase.shouldThrow) {
            await expect(service.validateCertificateRequest("template-123", request)).rejects.toThrow(
              `TTL '${testCase.ttl}' is not in a supported format. Use a number followed by h, d or y, such as 24h, 90d or 1y.`
            );
          } else {
            const result = await service.validateCertificateRequest("template-123", request);
            expect(result.isValid).toBe(testCase.shouldBeValid);
          }
        })
      );
    });

    it("should allow optional key usages and extended key usages", async () => {
      const requestWithOptionalUsages = {
        ...validRequest,
        keyUsages: [
          CertKeyUsageType.DIGITAL_SIGNATURE,
          CertKeyUsageType.KEY_ENCIPHERMENT,
          CertKeyUsageType.DATA_ENCIPHERMENT
        ],
        extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH, CertExtendedKeyUsageType.CLIENT_AUTH]
      };

      const result = await service.validateCertificateRequest("template-123", requestWithOptionalUsages);

      expect(result.isValid).toBe(true);
    });

    it("should validate wildcard patterns in allow attributes", async () => {
      const wildcardTemplate = {
        ...sampleTemplate,
        attributes: [
          {
            type: CertSubjectAttributeType.COMMON_NAME,
            rule: CertAttributeRule.ALLOW,
            value: "*.example.com"
          }
        ]
      };
      mockCertificatePolicyDAL.findById.mockResolvedValue(wildcardTemplate);

      const requestWithWildcard = {
        commonName: "api.example.com",
        keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
        extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
        subjectAlternativeNames: [
          { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" },
          { type: CertSubjectAlternativeNameType.EMAIL, value: "admin@example.com" }
        ],
        validity: { ttl: "30d" }
      };

      const result = await service.validateCertificateRequest("template-123", requestWithWildcard);
      expect(result.isValid).toBe(true);
    });

    it("should reject wildcard patterns that don't match", async () => {
      const wildcardTemplate = {
        ...sampleTemplate,
        attributes: [
          {
            type: CertSubjectAttributeType.COMMON_NAME,
            rule: CertAttributeRule.ALLOW,
            value: "*.example.com"
          }
        ]
      };
      mockCertificatePolicyDAL.findById.mockResolvedValue(wildcardTemplate);

      const requestWithNonMatchingWildcard = {
        commonName: "api.notexample.com",
        keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
        extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
        subjectAlternativeNames: [
          { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" },
          { type: CertSubjectAlternativeNameType.EMAIL, value: "admin@example.com" }
        ],
        validity: { ttl: "30d" }
      };

      const result = await service.validateCertificateRequest("template-123", requestWithNonMatchingWildcard);
      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "common_name value 'api.notexample.com' does not match allowed patterns: '*.example.com', 'example.com'"
      );
    });

    it("should require attribute value when allow rule exists", async () => {
      const emptyAllowTemplate = {
        ...sampleTemplate,
        attributes: [
          {
            type: CertSubjectAttributeType.COMMON_NAME,
            rule: CertAttributeRule.ALLOW,
            value: "example.com"
          }
        ]
      };
      mockCertificatePolicyDAL.findById.mockResolvedValue(emptyAllowTemplate);

      const requestWithoutCommonName = {
        keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
        extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
        subjectAlternativeNames: [
          { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" },
          { type: CertSubjectAlternativeNameType.EMAIL, value: "admin@example.com" }
        ],
        validity: { ttl: "30d" }
      };

      const result = await service.validateCertificateRequest("template-123", requestWithoutCommonName);
      expect(result.isValid).toBe(true);
    });

    const buildSubjectPolicy = (subject: TTemplateV2Policy["subject"]): TCertificatePolicy =>
      ({
        id: "template-123",
        projectId: "project-123",
        name: "subject-only-template",
        description: null,
        subject,
        createdAt: new Date(),
        updatedAt: new Date()
      }) as unknown as TCertificatePolicy;

    it("should allow domain components that match an allowed sequence in order", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(
        buildSubjectPolicy([
          { type: CertSubjectAttributeType.COMMON_NAME, allowed: ["*-CA"] },
          {
            type: CertSubjectAttributeType.DOMAIN_COMPONENT,
            allowed: ["app,example,auth"]
          }
        ])
      );

      const request: TCertificateRequest = {
        commonName: "auth-AD-MANAGER02-CA",
        domainComponents: ["app", "example", "auth"]
      };

      const result = await service.validateCertificateRequest("template-123", request);
      expect(result.isValid).toBe(true);
    });

    it("should reject the allowed domain components when they arrive in another order", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(
        buildSubjectPolicy([
          { type: CertSubjectAttributeType.COMMON_NAME, allowed: ["*-CA"] },
          {
            type: CertSubjectAttributeType.DOMAIN_COMPONENT,
            allowed: ["app,example,auth"]
          }
        ])
      );

      const request: TCertificateRequest = {
        commonName: "auth-AD-MANAGER02-CA",
        domainComponents: ["auth", "example", "app"]
      };

      const result = await service.validateCertificateRequest("template-123", request);
      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "Domain components 'DC=auth,DC=example,DC=app' are not allowed by this policy. Allowed sequences: 'DC=app,DC=example,DC=auth'. Domain components are order-sensitive, so they must appear in the same order as the policy sequence. The same components in the opposite order would match, so check which end the client encoded first."
      );
    });

    it("should match a wildcard component only at its own position in the sequence", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(
        buildSubjectPolicy([
          {
            type: CertSubjectAttributeType.DOMAIN_COMPONENT,
            allowed: ["*,example,com"]
          }
        ])
      );

      const matching = await service.validateCertificateRequest("template-123", {
        domainComponents: ["corp", "example", "com"]
      });
      expect(matching.isValid).toBe(true);

      const reversed = await service.validateCertificateRequest("template-123", {
        domainComponents: ["com", "example", "corp"]
      });
      expect(reversed.isValid).toBe(false);
    });

    it("should reject a domain component sequence of a different length", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(
        buildSubjectPolicy([
          {
            type: CertSubjectAttributeType.DOMAIN_COMPONENT,
            allowed: ["example,com"]
          }
        ])
      );

      const result = await service.validateCertificateRequest("template-123", {
        domainComponents: ["corp", "example", "com"]
      });
      expect(result.isValid).toBe(false);
    });

    it("should deny a domain component sequence that matches a denied sequence", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(
        buildSubjectPolicy([
          { type: CertSubjectAttributeType.COMMON_NAME, allowed: ["*-CA"] },
          {
            type: CertSubjectAttributeType.DOMAIN_COMPONENT,
            denied: ["app,example,auth"]
          }
        ])
      );

      const denied = await service.validateCertificateRequest("template-123", {
        commonName: "auth-AD-MANAGER02-CA",
        domainComponents: ["app", "example", "auth"]
      });
      expect(denied.isValid).toBe(false);
      expect(denied.errors).toContain(
        "Domain components 'DC=app,DC=example,DC=auth' are denied by this policy. Denied sequences: 'DC=app,DC=example,DC=auth'"
      );

      const reordered = await service.validateCertificateRequest("template-123", {
        commonName: "auth-AD-MANAGER02-CA",
        domainComponents: ["auth", "example", "app"]
      });
      expect(reordered.isValid).toBe(true);
    });

    it("should enforce required domain component sequences", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(
        buildSubjectPolicy([
          { type: CertSubjectAttributeType.COMMON_NAME, allowed: ["*-CA"] },
          {
            type: CertSubjectAttributeType.DOMAIN_COMPONENT,
            required: ["app,example,auth"]
          }
        ])
      );

      const missing = await service.validateCertificateRequest("template-123", {
        commonName: "auth-AD-MANAGER02-CA"
      });
      expect(missing.isValid).toBe(false);
      expect(missing.errors).toContain(
        "The request is missing the required domain_component attribute. This policy requires one of: 'DC=app,DC=example,DC=auth'"
      );

      const outOfOrder = await service.validateCertificateRequest("template-123", {
        commonName: "auth-AD-MANAGER02-CA",
        domainComponents: ["auth", "example", "app"]
      });
      expect(outOfOrder.isValid).toBe(false);
      expect(outOfOrder.errors).toContain(
        "Domain components 'DC=auth,DC=example,DC=app' do not match any required sequence: 'DC=app,DC=example,DC=auth'. Domain components are order-sensitive, so they must appear in the same order as the policy sequence. The same components in the opposite order would match, so check which end the client encoded first."
      );

      const present = await service.validateCertificateRequest("template-123", {
        commonName: "auth-AD-MANAGER02-CA",
        domainComponents: ["app", "example", "auth"]
      });
      expect(present.isValid).toBe(true);
    });

    it("should accept any of several allowed domain component sequences", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(
        buildSubjectPolicy([
          {
            type: CertSubjectAttributeType.DOMAIN_COMPONENT,
            allowed: ["corp,example,com", "example,com"]
          }
        ])
      );

      const firstSequence = await service.validateCertificateRequest("template-123", {
        domainComponents: ["corp", "example", "com"]
      });
      expect(firstSequence.isValid).toBe(true);

      const secondSequence = await service.validateCertificateRequest("template-123", {
        domainComponents: ["example", "com"]
      });
      expect(secondSequence.isValid).toBe(true);
    });

    it("should reject domain components when the policy defines subject rules but no domain_component rule", async () => {
      mockCertificatePolicyDAL.findById.mockResolvedValue(
        buildSubjectPolicy([{ type: CertSubjectAttributeType.COMMON_NAME, allowed: ["*-CA"] }])
      );

      const request: TCertificateRequest = {
        commonName: "auth-AD-MANAGER02-CA",
        domainComponents: ["app", "example", "auth"]
      };

      const result = await service.validateCertificateRequest("template-123", request);
      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "Subject attribute domain_component is not allowed by the policy. Allowed subject attributes: common_name"
      );
    });

    it("should prevent certificates from including denied SANs", async () => {
      const denyTemplate = {
        ...sampleTemplate,
        sans: [
          ...sampleTemplate.sans!,
          {
            type: CertSubjectAlternativeNameType.EMAIL,
            denied: ["*@example.com"]
          }
        ]
      };
      mockCertificatePolicyDAL.findById.mockResolvedValue(denyTemplate);

      const requestWithProhibitedSan = {
        ...validRequest,
        subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.EMAIL as const, value: "test@example.com" }]
      };

      const result = await service.validateCertificateRequest("template-123", requestWithProhibitedSan);
      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(
        "email SAN 'test@example.com' matches the denied pattern '*@example.com'. Remove it from the request, or from the profile's default SANs if a default added it"
      );
    });

    describe("comprehensive template validation scenarios", () => {
      it("should handle template with minimal required fields only", async () => {
        const minimalTemplate = {
          ...sampleTemplate,
          subject: [
            {
              type: CertSubjectAttributeType.COMMON_NAME,
              allowed: ["*"]
            }
          ],
          keyUsages: {
            required: [CertKeyUsageType.DIGITAL_SIGNATURE]
          },
          extendedKeyUsages: {
            allowed: [CertExtendedKeyUsageType.SERVER_AUTH]
          },
          sans: [],
          validity: {
            max: "30d"
          },
          algorithms: undefined
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(minimalTemplate);

        const minimalReq = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE],
          validity: { ttl: "15d" }
        };

        const result = await service.validateCertificateRequest("template-123", minimalReq);
        expect(result.isValid).toBe(true);
      });

      it("should handle template with all fields set to allow", async () => {
        const allowTemplate = {
          ...sampleTemplate,
          subject: [
            {
              type: CertSubjectAttributeType.COMMON_NAME,
              allowed: ["*"]
            },
            {
              type: CertSubjectAttributeType.ORGANIZATION,
              allowed: ["*"]
            }
          ],
          keyUsages: {
            allowed: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT]
          },
          extendedKeyUsages: {
            allowed: [CertExtendedKeyUsageType.SERVER_AUTH, CertExtendedKeyUsageType.CLIENT_AUTH]
          },
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              allowed: ["*"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(allowTemplate);

        const emptyRequest = {
          validity: { ttl: "30d" }
        };

        const result = await service.validateCertificateRequest("template-123", emptyRequest);
        expect(result.isValid).toBe(true);
      });

      it("should handle template with SAN fields denied", async () => {
        const denyTemplate = {
          ...sampleTemplate,
          subject: [
            {
              type: CertSubjectAttributeType.COMMON_NAME,
              allowed: ["example.com"]
            }
          ],
          keyUsages: {
            required: [CertKeyUsageType.DIGITAL_SIGNATURE]
          },
          extendedKeyUsages: {
            required: [CertExtendedKeyUsageType.SERVER_AUTH]
          },
          sans: [
            {
              type: CertSubjectAlternativeNameType.EMAIL,
              denied: ["*"]
            },
            {
              type: CertSubjectAlternativeNameType.URI,
              denied: ["*"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(denyTemplate);

        const requestWithProhibited = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.EMAIL as const, value: "test@example.com" },
            { type: CertSubjectAlternativeNameType.URI as const, value: "https://example.com" }
          ],
          validity: { ttl: "30d" }
        };

        const result = await service.validateCertificateRequest("template-123", requestWithProhibited);
        expect(result.isValid).toBe(false);
        expect(result.errors).toContain(
          "email SAN 'test@example.com' matches the denied pattern '*'. Remove it from the request, or from the profile's default SANs if a default added it"
        );
        expect(result.errors).toContain(
          "uri SAN 'https://example.com' matches the denied pattern '*'. Remove it from the request, or from the profile's default SANs if a default added it"
        );
      });

      it("should validate complex attribute value constraints", async () => {
        const constrainedTemplate = {
          ...sampleTemplate,
          subject: [
            {
              type: CertSubjectAttributeType.COMMON_NAME,
              allowed: ["example.com", "test.com"]
            }
          ],
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              allowed: ["*.example.com"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(constrainedTemplate);

        const validConstrainedRequest = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const validResult = await service.validateCertificateRequest("template-123", validConstrainedRequest);
        expect(validResult.isValid).toBe(true);

        const invalidConstrainedRequest = {
          commonName: "forbidden.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const invalidResult = await service.validateCertificateRequest("template-123", invalidConstrainedRequest);
        expect(invalidResult.isValid).toBe(false);
        expect(invalidResult.errors).toContain(
          "common_name value 'forbidden.com' is not in the allowed values: 'example.com', 'test.com'"
        );
      });

      it("should validate SAN value constraints with multiple types", async () => {
        const sanTemplate = {
          ...sampleTemplate,
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              required: ["*.example.com"]
            },
            {
              type: CertSubjectAlternativeNameType.IP_ADDRESS,
              allowed: ["192.168.1.*"]
            },
            {
              type: CertSubjectAlternativeNameType.EMAIL,
              required: ["*@example.com"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(sanTemplate);

        const validSanRequest = {
          commonName: "api.example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.DNS_NAME as const, value: "api.example.com" },
            { type: CertSubjectAlternativeNameType.IP_ADDRESS as const, value: "192.168.1.100" },
            { type: CertSubjectAlternativeNameType.EMAIL as const, value: "admin@example.com" }
          ],
          validity: { ttl: "30d" }
        };

        const validResult = await service.validateCertificateRequest("template-123", validSanRequest);
        expect(validResult.isValid).toBe(true);

        const missingSanRequest = {
          commonName: "api.example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.DNS_NAME as const, value: "api.example.com" }
          ],
          validity: { ttl: "30d" }
        };

        const missingResult = await service.validateCertificateRequest("template-123", missingSanRequest);
        expect(missingResult.isValid).toBe(false);
        expect(missingResult.errors).toContain(
          "The request has no email SAN matching the required pattern '*@example.com'. Add one to the request"
        );
      });

      it("should validate key usage combinations thoroughly", async () => {
        const keyUsageTemplate = {
          ...sampleTemplate,
          keyUsages: {
            required: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
            allowed: [
              CertKeyUsageType.DIGITAL_SIGNATURE,
              CertKeyUsageType.KEY_ENCIPHERMENT,
              CertKeyUsageType.DATA_ENCIPHERMENT,
              CertKeyUsageType.KEY_AGREEMENT
            ]
          },
          extendedKeyUsages: {
            required: [CertExtendedKeyUsageType.SERVER_AUTH],
            allowed: [
              CertExtendedKeyUsageType.SERVER_AUTH,
              CertExtendedKeyUsageType.CLIENT_AUTH,
              CertExtendedKeyUsageType.EMAIL_PROTECTION
            ]
          },
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              allowed: ["*.example.com"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(keyUsageTemplate);

        const minimalUsageRequest = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const minimalResult = await service.validateCertificateRequest("template-123", minimalUsageRequest);
        expect(minimalResult.isValid).toBe(true);

        const extendedUsageRequest = {
          commonName: "example.com",
          keyUsages: [
            CertKeyUsageType.DIGITAL_SIGNATURE,
            CertKeyUsageType.KEY_ENCIPHERMENT,
            CertKeyUsageType.DATA_ENCIPHERMENT
          ],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH, CertExtendedKeyUsageType.CLIENT_AUTH],
          validity: { ttl: "30d" }
        };

        const extendedResult = await service.validateCertificateRequest("template-123", extendedUsageRequest);
        expect(extendedResult.isValid).toBe(true);

        const forbiddenUsageRequest = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT, CertKeyUsageType.CRL_SIGN],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const forbiddenResult = await service.validateCertificateRequest("template-123", forbiddenUsageRequest);
        expect(forbiddenResult.isValid).toBe(false);
        expect(forbiddenResult.errors).toContain(
          "The request includes key usages the policy does not allow: crl_sign. Allowed key usages: digital_signature, key_encipherment, data_encipherment, key_agreement"
        );
      });

      it("should validate algorithm constraints thoroughly", async () => {
        const algorithmTemplate = {
          ...sampleTemplate,
          algorithms: {
            signature: ["RSA-SHA256", "RSA-SHA512"],
            keyAlgorithm: ["RSA-2048", "RSA-4096"]
          },
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              allowed: ["*"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(algorithmTemplate);

        const validAlgoRequest = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          signatureAlgorithm: "RSA-SHA512",
          keyAlgorithm: "RSA_4096",
          validity: { ttl: "30d" }
        };

        const validResult = await service.validateCertificateRequest("template-123", validAlgoRequest);
        expect(validResult.isValid).toBe(true);

        const invalidSigRequest = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          signatureAlgorithm: "ECDSA-SHA256",
          keyAlgorithm: "RSA_2048",
          validity: { ttl: "30d" }
        };

        const invalidSigResult = await service.validateCertificateRequest("template-123", invalidSigRequest);
        expect(invalidSigResult.isValid).toBe(false);
        expect(invalidSigResult.errors).toContain(
          "Signature algorithm 'ECDSA-SHA256' is not allowed by the policy. Allowed signature algorithms: RSA-SHA256, RSA-SHA512"
        );

        const invalidKeyRequest = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          signatureAlgorithm: "RSA-SHA256",
          keyAlgorithm: "EC_prime256v1",
          validity: { ttl: "30d" }
        };

        const invalidKeyResult = await service.validateCertificateRequest("template-123", invalidKeyRequest);
        expect(invalidKeyResult.isValid).toBe(false);
        expect(invalidKeyResult.errors).toContain(
          "Key algorithm 'EC_prime256v1' is not allowed by the policy. Allowed key algorithms: RSA_2048, RSA_4096"
        );
      });

      it("should validate validity period edge cases", async () => {
        const validityTemplate = {
          ...sampleTemplate,
          validity: {
            max: "365d"
          },
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              allowed: ["*"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(validityTemplate);

        const testCases = [
          { ttl: "1d", shouldBeValid: true, description: "minimum duration" },
          { ttl: "365d", shouldBeValid: true, description: "maximum duration" },
          { ttl: "366d", shouldBeValid: false, description: "exceeds maximum" },
          { ttl: "23h", shouldBeValid: true, description: "valid duration under max" },
          { ttl: "24h", shouldBeValid: true, description: "exactly 1 day in hours" },
          { ttl: "8760h", shouldBeValid: true, description: "exactly 365 days in hours" },
          { ttl: "12m", shouldBeValid: true, description: "exactly 365 days in months" },
          { ttl: "1y", shouldBeValid: true, description: "exactly 365 days in years" }
        ];

        await Promise.all(
          testCases.map(async (testCase) => {
            const request = {
              commonName: "example.com",
              keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
              extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
              validity: { ttl: testCase.ttl }
            };

            const result = await service.validateCertificateRequest("template-123", request);
            expect(result.isValid).toBe(testCase.shouldBeValid);

            if (!testCase.shouldBeValid) {
              expect(result.errors.length).toBeGreaterThan(0);
            }
          })
        );
      });
    });

    describe("unlisted field validation", () => {
      it("should reject requests with unlisted subject attributes", async () => {
        const templateWithLimitedAttributes = {
          ...sampleTemplate,
          subject: [
            {
              type: CertSubjectAttributeType.COMMON_NAME,
              allowed: ["*"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(templateWithLimitedAttributes);

        const requestWithUnlistedKeyUsage = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.ENCIPHER_ONLY], // ENCIPHER_ONLY not allowed
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const result = await service.validateCertificateRequest("template-123", requestWithUnlistedKeyUsage);
        expect(result.isValid).toBe(false);
        expect(result.errors).toContain(
          "The request includes key usages the policy does not allow: encipher_only. Allowed key usages: digital_signature, key_encipherment, data_encipherment"
        );
      });

      it("should reject requests with unlisted SAN types", async () => {
        const templateWithLimitedSans = {
          ...sampleTemplate,
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              allowed: ["*"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(templateWithLimitedSans);

        const requestWithUnlistedSan = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.EMAIL as const, value: "test@example.com" } // This should be rejected
          ],
          validity: { ttl: "30d" }
        };

        const result = await service.validateCertificateRequest("template-123", requestWithUnlistedSan);
        expect(result.isValid).toBe(false);
        expect(result.errors).toContain("SAN type email is not allowed by the policy. Allowed SAN types: dns_name");
      });

      it("should allow any key usages when template does not define key-usage rules", async () => {
        const templateWithoutKeyUsages = {
          ...sampleTemplate,
          keyUsages: undefined
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(templateWithoutKeyUsages);

        const requestWithKeyUsages = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE], // undefined policy = allow all
          validity: { ttl: "30d" }
        };

        const result = await service.validateCertificateRequest("template-123", requestWithKeyUsages);
        expect(result.errors).not.toContain("Key usages are not allowed by this policy (not defined in template)");
      });

      it("should allow any algorithms when template does not define algorithm rules", async () => {
        const templateWithoutAlgorithms = {
          ...sampleTemplate,
          algorithms: undefined
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(templateWithoutAlgorithms);

        const requestWithAlgorithms = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          signatureAlgorithm: "RSA-SHA256", // undefined policy = allow all
          keyAlgorithm: "RSA-2048", // undefined policy = allow all
          validity: { ttl: "30d" }
        };

        const result = await service.validateCertificateRequest("template-123", requestWithAlgorithms);
        expect(result.errors.some((error) => error.startsWith("Signature algorithm 'RSA-SHA256'"))).toBe(false);
        expect(result.errors.some((error) => error.startsWith("Key algorithm 'RSA-2048'"))).toBe(false);
      });
    });

    describe("comprehensive subject attribute validation", () => {
      it("should validate all subject attribute types", async () => {
        const comprehensiveTemplate = {
          ...sampleTemplate,
          subject: [
            {
              type: CertSubjectAttributeType.COMMON_NAME,
              required: ["*"]
            }
          ],
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              allowed: ["*"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(comprehensiveTemplate);

        const validComprehensiveRequest = {
          commonName: "example.com",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const validResult = await service.validateCertificateRequest("template-123", validComprehensiveRequest);
        expect(validResult.isValid).toBe(true);

        // Test missing mandatory field
        const missingCommonNameRequest = {
          ...validComprehensiveRequest,
          commonName: undefined
        };

        const missingCommonNameResult = await service.validateCertificateRequest(
          "template-123",
          missingCommonNameRequest
        );
        expect(missingCommonNameResult.isValid).toBe(false);
        expect(missingCommonNameResult.errors).toContain(
          "The request is missing the required common_name attribute. The policy requires a value matching: '*'"
        );
      });
    });

    describe("improved wildcard pattern validation", () => {
      it("should handle complex wildcard patterns", async () => {
        const wildcardTemplate = {
          ...sampleTemplate,
          subject: [
            {
              type: CertSubjectAttributeType.COMMON_NAME,
              allowed: ["v1.api.example.com", "service-auth.internal.com", "exact-match.com"]
            }
          ],
          sans: []
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(wildcardTemplate);

        const testCases = [
          // Valid patterns
          { commonName: "v1.api.example.com", shouldBeValid: true },
          { commonName: "service-auth.internal.com", shouldBeValid: true },
          { commonName: "exact-match.com", shouldBeValid: true },
          // Invalid patterns
          { commonName: "api.example.com", shouldBeValid: false }, // Missing subdomain for *.api.example.com
          { commonName: "service.internal.com", shouldBeValid: false }, // Missing dash and wildcard part
          { commonName: "not-exact-match.com", shouldBeValid: false }
        ];

        for (const testCase of testCases) {
          const request = {
            commonName: testCase.commonName,
            keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
            extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
            validity: { ttl: "30d" }
          };

          const result = await service.validateCertificateRequest("template-123", request);
          expect(result.isValid).toBe(testCase.shouldBeValid);

          if (!testCase.shouldBeValid) {
            expect(
              result.errors.some(
                (error) =>
                  error.includes("does not match allowed patterns") || error.includes("is not in the allowed values")
              )
            ).toBe(true);
          }
        }
      });

      it("should handle special regex characters in wildcard patterns", async () => {
        const specialCharTemplate = {
          ...sampleTemplate,
          subject: [
            {
              type: CertSubjectAttributeType.COMMON_NAME,
              allowed: ["*.test-site.com", "service[1-9].example.com", "api.{prod,staging}.com"]
            }
          ],
          sans: []
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(specialCharTemplate);

        const testCases = [
          { commonName: "app.test-site.com", shouldBeValid: true },
          { commonName: "service[1-9].example.com", shouldBeValid: true }, // Should match exactly, not as regex
          { commonName: "service1.example.com", shouldBeValid: false }, // Should not match as regex pattern
          { commonName: "api.{prod,staging}.com", shouldBeValid: true }, // Should match exactly
          { commonName: "api.prod.com", shouldBeValid: false } // Should not match as regex pattern
        ];

        for (const testCase of testCases) {
          const request = {
            commonName: testCase.commonName,
            keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
            extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
            validity: { ttl: "30d" }
          };

          const result = await service.validateCertificateRequest("template-123", request);
          expect(result.isValid).toBe(testCase.shouldBeValid);
        }
      });
    });

    describe("algorithm validation", () => {
      it("should validate signature algorithm constraints", async () => {
        const algorithmTemplate = {
          ...sampleTemplate,
          algorithms: {
            signature: ["RSA-SHA256", "RSA-SHA512", "ECDSA-SHA256"],
            keyAlgorithm: ["RSA_2048", "RSA_4096", "EC_prime256v1"]
          },
          sans: [
            {
              type: CertSubjectAlternativeNameType.IP_ADDRESS,
              allowed: ["*"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(algorithmTemplate);

        const testCases = [
          {
            signatureAlgorithm: "RSA-SHA256",
            keyAlgorithm: "RSA_2048",
            shouldBeValid: true,
            description: "allowed algorithms"
          },
          {
            signatureAlgorithm: "RSA-SHA512",
            keyAlgorithm: "RSA_4096",
            shouldBeValid: true,
            description: "different allowed algorithms"
          },
          {
            signatureAlgorithm: "ECDSA-SHA256",
            keyAlgorithm: "EC_prime256v1",
            shouldBeValid: true,
            description: "ECDSA algorithms"
          },
          {
            signatureAlgorithm: "MD5-RSA",
            keyAlgorithm: "RSA_2048",
            shouldBeValid: false,
            description: "disallowed signature algorithm"
          },
          {
            signatureAlgorithm: "RSA-SHA256",
            keyAlgorithm: "RSA_1024",
            shouldBeValid: false,
            description: "disallowed key algorithm"
          },
          {
            signatureAlgorithm: undefined,
            keyAlgorithm: undefined,
            shouldBeValid: true,
            description: "no algorithms specified (should use defaults)"
          }
        ];

        for (const testCase of testCases) {
          const request = {
            commonName: "example.com",
            validity: { ttl: "30d" },
            keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
            extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
            subjectAlternativeNames: [
              { type: CertSubjectAlternativeNameType.IP_ADDRESS as const, value: "192.168.1.1" }
            ],
            signatureAlgorithm: testCase.signatureAlgorithm,
            keyAlgorithm: testCase.keyAlgorithm
          };

          const result = await service.validateCertificateRequest("template-123", request);
          expect(result.isValid).toBe(testCase.shouldBeValid);

          if (!testCase.shouldBeValid) {
            expect(result.errors.length).toBeGreaterThan(0);
            expect(result.errors.some((error) => error.includes("algorithm") || error.includes("Algorithm"))).toBe(
              true
            );
          }
        }
      });

      it("should validate when no algorithm constraints are defined but no algorithms in request", async () => {
        const templateWithoutAlgorithms = {
          ...sampleTemplate,
          algorithms: undefined,
          sans: undefined
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(templateWithoutAlgorithms);

        const request = {
          commonName: "example.com",
          validity: { ttl: "30d" },
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH]
        };

        const result = await service.validateCertificateRequest("template-123", request);
        expect(result.isValid).toBe(true);
        expect(result.errors).toHaveLength(0);
      });

      it("should allow any algorithms when template has no algorithm constraints", async () => {
        const templateWithoutAlgorithms = {
          ...sampleTemplate,
          algorithms: undefined
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(templateWithoutAlgorithms);

        const requestWithAlgorithms = {
          commonName: "example.com",
          validity: { ttl: "30d" },
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS as const, value: "192.168.1.1" }],
          signatureAlgorithm: "RSA-SHA256",
          keyAlgorithm: "RSA_2048"
        };

        const result = await service.validateCertificateRequest("template-123", requestWithAlgorithms);
        expect(result.errors.some((error) => error.startsWith("Signature algorithm 'RSA-SHA256'"))).toBe(false);
        expect(result.errors.some((error) => error.startsWith("Key algorithm 'RSA_2048'"))).toBe(false);
      });

      it("should allow requests that match any of multiple attribute policies of same type", async () => {
        const multipleAttributePoliciesTemplate = {
          ...sampleTemplate,
          subject: [
            {
              type: CertSubjectAttributeType.COMMON_NAME,
              allowed: ["*.infisical.com", "*.infisical2.com"]
            }
          ],
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              allowed: ["*.infisical.com", "*.infisical2.com"]
            }
          ]
        };
        mockCertificatePolicyDAL.findById.mockResolvedValue(multipleAttributePoliciesTemplate);

        // Test case that matches first policy
        const requestMatchingFirstPolicy = {
          commonName: "test.infisical.com",
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.DNS_NAME as const, value: "api.infisical.com" }
          ],
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const result1 = await service.validateCertificateRequest("template-123", requestMatchingFirstPolicy);
        expect(result1.isValid).toBe(true);

        // Test case that matches second policy
        const requestMatchingSecondPolicy = {
          commonName: "test.infisical2.com",
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.DNS_NAME as const, value: "api.infisical2.com" }
          ],
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const result2 = await service.validateCertificateRequest("template-123", requestMatchingSecondPolicy);
        expect(result2.isValid).toBe(true);

        // Test case that matches neither policy
        const requestMatchingNeitherPolicy = {
          commonName: "test.example.com",
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.DNS_NAME as const, value: "api.example.com" }
          ],
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const result3 = await service.validateCertificateRequest("template-123", requestMatchingNeitherPolicy);
        expect(result3.isValid).toBe(false);
        expect(result3.errors).toContain(
          "common_name value 'test.example.com' does not match allowed patterns: '*.infisical.com', '*.infisical2.com'"
        );
      });
    });

    describe("New validation logic with allow/deny/require", () => {
      it("should validate complex attribute value constraints", async () => {
        const complexTemplate = {
          ...sampleTemplate,
          subject: [
            {
              type: CertSubjectAttributeType.COMMON_NAME,
              allowed: ["*.example.com"]
            },
            {
              type: CertSubjectAttributeType.ORGANIZATION,
              allowed: ["Example*"]
            },
            {
              type: CertSubjectAttributeType.COUNTRY,
              denied: ["XX"]
            }
          ],
          sans: []
        };

        mockCertificatePolicyDAL.findById.mockResolvedValue(complexTemplate);

        const validComplexRequest = {
          commonName: "api.example.com",
          organization: "Example Corp",
          country: "US",
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const result1 = await service.validateCertificateRequest("template-123", validComplexRequest);
        expect(result1.isValid).toBe(true);

        const invalidCountryRequest = { ...validComplexRequest, country: "XX" };
        const result2 = await service.validateCertificateRequest("template-123", invalidCountryRequest);
        expect(result2.isValid).toBe(false);
        expect(result2.errors).toContain("country value 'XX' is denied by the policy. Denied values: 'XX'");
        const invalidOrgRequest = { ...validComplexRequest, organization: "Different Corp" };
        const result3 = await service.validateCertificateRequest("template-123", invalidOrgRequest);
        expect(result3.isValid).toBe(false);
        expect(result3.errors).toContain(
          "organization value 'Different Corp' does not match allowed patterns: 'Example*'"
        );
      });

      it("should handle SAN allow/deny/require logic", async () => {
        const sanTemplate = {
          ...sampleTemplate,
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              allowed: ["*.example.com"]
            },
            {
              type: CertSubjectAlternativeNameType.EMAIL,
              required: ["*@example.com"]
            },
            {
              type: CertSubjectAlternativeNameType.IP_ADDRESS,
              denied: ["192.168.1.*"]
            }
          ]
        };

        mockCertificatePolicyDAL.findById.mockResolvedValue(sanTemplate);

        const validSanRequest = {
          commonName: "api.example.com",
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" },
            { type: CertSubjectAlternativeNameType.EMAIL, value: "admin@example.com" }
          ],
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const result1 = await service.validateCertificateRequest("template-123", validSanRequest);
        expect(result1.isValid).toBe(true);

        const missingEmailRequest = {
          ...validSanRequest,
          subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" }]
        };

        const result2 = await service.validateCertificateRequest("template-123", missingEmailRequest);
        expect(result2.isValid).toBe(false);
        expect(result2.errors).toContain(
          "The request has no email SAN matching the required pattern '*@example.com'. Add one to the request"
        );

        const deniedIpRequest = {
          ...validSanRequest,
          subjectAlternativeNames: [
            ...validSanRequest.subjectAlternativeNames,
            { type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "192.168.1.100" }
          ]
        };

        const result3 = await service.validateCertificateRequest("template-123", deniedIpRequest);
        expect(result3.isValid).toBe(false);
        expect(result3.errors).toContain(
          "ip_address SAN '192.168.1.100' matches the denied pattern '192.168.1.*'. Remove it from the request, or from the profile's default SANs if a default added it"
        );
      });

      it("should validate wildcard patterns correctly", async () => {
        const wildcardTemplate = {
          ...sampleTemplate,
          subject: [
            {
              type: CertSubjectAttributeType.COMMON_NAME,
              allowed: ["*.acme.com"]
            }
          ],
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              allowed: ["*.api.acme.com"]
            }
          ]
        };

        mockCertificatePolicyDAL.findById.mockResolvedValue(wildcardTemplate);

        const testCases = [
          { cn: "api.acme.com", san: "v1.api.acme.com", shouldPass: true },
          { cn: "www.acme.com", san: "beta.api.acme.com", shouldPass: true },
          { cn: "acme.com", san: "api.acme.com", shouldPass: false }, // Missing subdomain
          { cn: "api.notacme.com", san: "v1.api.acme.com", shouldPass: false }, // Wrong domain
          { cn: "api.acme.com", san: "api.acme.com", shouldPass: false } // SAN missing required subdomain
        ];

        for (const testCase of testCases) {
          const request = {
            commonName: testCase.cn,
            subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: testCase.san }],
            keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
            extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
            validity: { ttl: "30d" }
          };

          const result = await service.validateCertificateRequest("template-123", request);
          expect(result.isValid).toBe(testCase.shouldPass);
        }
      });

      it("should enforce multiple required SAN types", async () => {
        const multiRequiredTemplate = {
          ...sampleTemplate,
          sans: [
            {
              type: CertSubjectAlternativeNameType.DNS_NAME,
              required: ["*.example.com"]
            },
            {
              type: CertSubjectAlternativeNameType.EMAIL,
              required: ["*@example.com"]
            },
            {
              type: CertSubjectAlternativeNameType.URI,
              required: ["https://*.example.com/*"]
            }
          ]
        };

        mockCertificatePolicyDAL.findById.mockResolvedValue(multiRequiredTemplate);

        const completeRequest = {
          commonName: "api.example.com",
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" },
            { type: CertSubjectAlternativeNameType.EMAIL, value: "admin@example.com" },
            { type: CertSubjectAlternativeNameType.URI, value: "https://api.example.com/webhook" }
          ],
          keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
          extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
          validity: { ttl: "30d" }
        };

        const result1 = await service.validateCertificateRequest("template-123", completeRequest);
        expect(result1.isValid).toBe(true);

        const incompleteRequest = {
          ...completeRequest,
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" },
            { type: CertSubjectAlternativeNameType.EMAIL, value: "admin@example.com" }
          ]
        };

        const result2 = await service.validateCertificateRequest("template-123", incompleteRequest);
        expect(result2.isValid).toBe(false);
        expect(result2.errors).toContain(
          "The request has no uri SAN matching the required pattern 'https://*.example.com/*'. Add one to the request"
        );
      });
    });
  });
});
