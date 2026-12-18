import * as x509 from "@peculiar/x509";
import { afterEach, beforeEach, describe, expect, it, type Mock, test, vi } from "vitest";

import { CaType } from "../certificate-authority/certificate-authority-enums";
import { CertSubjectAlternativeNameType } from "../certificate-common/certificate-constants";
import { encodeCustomExtensionValue, resolveCustomExtensions } from "../certificate-common/certificate-extension-fns";
import { assertCertificatesPerApplicationLimit } from "../certificate-common/certificate-quota-fns";
import { TCertificateRequest, TPolicyValidationOptions } from "../certificate-policy/certificate-policy-types";
import { EnrollmentType } from "../certificate-profile/certificate-profile-types";
import { CertificateRequestStatus } from "../certificate-request/certificate-request-types";
import { CertStatus } from "../certificate/certificate-types";
import {
  certificateApprovalServiceFactory,
  TIssueCertificateFromApprovedRequestDeps
} from "./certificate-approval-fns";
import { TAltNameEntry } from "./certificate-v3-types";

vi.mock("../certificate-common/certificate-issuance-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../certificate-common/certificate-issuance-utils")>()),
  validateAlgorithmCompatibility: vi.fn(),
  validateCaSupport: vi.fn(),
  resolveEffectiveApiConfig: vi.fn().mockResolvedValue(undefined)
}));

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), isCloud: false }) };
});

vi.mock("../certificate-common/certificate-quota-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../certificate-common/certificate-quota-fns")>()),
  assertCertificateQuotaForProject: vi.fn().mockResolvedValue({
    quotaOrgId: null,
    isNewQuotaKey: false,
    isWildcard: false
  }),
  recordNewCertificateQuotaKey: vi.fn(),
  assertCertificatesPerApplicationLimit: vi.fn()
}));

vi.mock("@app/services/certificate-authority/certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/services/certificate-authority/certificate-authority-fns")>()),
  assertCaInProfileProject: vi.fn()
}));

const SIGNING_STOPPED = new Error("signing stopped by test");
const TEMPLATE_INFO_OID = "1.3.6.1.4.1.311.21.7";
const SID_OID = "1.3.6.1.4.1.311.25.2";
const AD_NAME = "laptop01.corp.example.com";

const buildCsrPem = async (commonName?: string) => {
  const algorithm = {
    name: "RSASSA-PKCS1-v1_5",
    hash: "SHA-256",
    publicExponent: new Uint8Array([1, 0, 1]),
    modulusLength: 2048
  };
  const keys = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: commonName ? `CN=${commonName}` : undefined,
    keys,
    signingAlgorithm: algorithm
  });
  return csr.toString("pem");
};

describe("certificateApprovalService issuing an approved request", () => {
  let deps: Record<string, Record<string, Mock<(...args: never[]) => unknown>>>;

  const profile = {
    id: "profile-id",
    slug: "windows-computers",
    projectId: "project-id",
    caId: "ca-id",
    certificatePolicyId: "policy-id",
    enrollmentType: EnrollmentType.API,
    defaults: { customExtensions: [{ oid: TEMPLATE_INFO_OID, critical: false, value: "profile-copy" }] }
  };

  const storedRequest = (overrides: Record<string, unknown>) => ({
    id: "request-id",
    status: CertificateRequestStatus.PENDING,
    profileId: profile.id,
    ttl: "30d",
    commonName: null,
    altNames: null,
    customExtensions: null,
    keyUsages: null,
    extendedKeyUsages: null,
    basicConstraints: null,
    notBefore: null,
    notAfter: null,
    signatureAlgorithm: null,
    keyAlgorithm: null,
    applicationId: null,
    ...overrides
  });

  const signInput = () =>
    deps.internalCaService.signCertFromCa.mock.calls[0][0] as {
      subjectOverride?: x509.Name;
      altNames?: string;
      altNameEntries?: TAltNameEntry[];
      ttl: string;
      notBefore?: string;
      notAfter?: string;
      customExtensions: { oid: string; value: string }[];
    };

  beforeEach(() => {
    deps = {
      projectDAL: { findById: vi.fn().mockResolvedValue({ id: "project-id", orgId: "org-id" }) },
      certificateRequestDAL: { findById: vi.fn(), updateById: vi.fn() },
      certificateDAL: { primaryNode: vi.fn() },
      certificateProfileDAL: { findByIdWithConfigs: vi.fn().mockResolvedValue(profile) },
      certificateAuthorityDAL: {
        findByIdWithAssociatedCa: vi.fn().mockResolvedValue({ id: "ca-id", projectId: "project-id", externalCa: null })
      },
      certificatePolicyService: {
        getPolicyById: vi.fn().mockResolvedValue({ id: "policy-id", basicConstraints: null }),
        validateCertificateRequest: vi.fn().mockResolvedValue({
          isValid: true,
          errors: [],
          resolvedCustomExtensions: [{ oid: TEMPLATE_INFO_OID, critical: false, value: "profile-copy" }]
        })
      },
      internalCaService: { signCertFromCa: vi.fn().mockRejectedValue(SIGNING_STOPPED), issueCertFromCa: vi.fn() }
    };
  });

  const policyCheckedRequest = () =>
    deps.certificatePolicyService.validateCertificateRequest.mock.calls[0][1] as TCertificateRequest;

  const issue = async (request: Record<string, unknown>, renewalOfCertificateId?: string) => {
    deps.certificateRequestDAL.findById.mockResolvedValue(request);
    const service = certificateApprovalServiceFactory(deps as unknown as TIssueCertificateFromApprovedRequestDeps);
    await expect(service.issueCertificate("request-id", renewalOfCertificateId)).rejects.toThrow(SIGNING_STOPPED);
  };

  test("counts an approved request with no application against its profile", async () => {
    vi.mocked(assertCertificatesPerApplicationLimit).mockClear();

    await issue(storedRequest({ csr: await buildCsrPem("a.example.com") }));

    expect(assertCertificatesPerApplicationLimit).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project-id", applicationId: null, profileId: "profile-id" })
    );
  });

  const renewalOf = (notAfter: Date) => ({
    id: "original-certificate-id",
    status: CertStatus.ACTIVE,
    revokedAt: null,
    renewedByCertificateId: null,
    notAfter
  });

  test("never counts an approved renewal of a certificate that still counts", async () => {
    vi.mocked(assertCertificatesPerApplicationLimit).mockClear();
    deps.certificateDAL.findById = vi.fn().mockResolvedValue(renewalOf(new Date(Date.now() + 86_400_000)));

    await issue(
      storedRequest({ applicationId: "app-id", csr: await buildCsrPem("a.example.com") }),
      "original-certificate-id"
    );

    expect(assertCertificatesPerApplicationLimit).not.toHaveBeenCalled();
  });

  test("counts an approved renewal whose original expired while the approval was pending", async () => {
    vi.mocked(assertCertificatesPerApplicationLimit).mockClear();
    deps.certificateDAL.findById = vi.fn().mockResolvedValue(renewalOf(new Date(Date.now() - 1000)));

    await issue(
      storedRequest({ applicationId: "app-id", csr: await buildCsrPem("a.example.com") }),
      "original-certificate-id"
    );

    expect(assertCertificatesPerApplicationLimit).toHaveBeenCalledWith(
      expect.objectContaining({ applicationId: "app-id", profileId: "profile-id" })
    );
  });

  test("signs an approved Microsoft Autoenrollment request for the Active Directory name, not the request's", async () => {
    await issue(
      storedRequest({
        enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
        csr: await buildCsrPem(),
        commonName: AD_NAME,
        altNames: [{ type: "dns_name", value: AD_NAME }]
      })
    );

    expect(signInput().subjectOverride?.toString()).toBe(`CN=${AD_NAME}`);
    expect(signInput().altNameEntries).toEqual([{ type: CertSubjectAlternativeNameType.DNS_NAME, value: AD_NAME }]);
    const validationOptions = deps.certificatePolicyService.validateCertificateRequest.mock.calls[0][2] as
      | TPolicyValidationOptions
      | undefined;
    expect(validationOptions?.encodedNames).toBeUndefined();
  });

  test("signs the extensions policy validation returns, which carry the issuer's", async () => {
    const resolvedCustomExtensions = [
      { oid: TEMPLATE_INFO_OID, critical: false, value: "issuer-copy", issuerAdded: true },
      { oid: SID_OID, critical: false, value: "sid", issuerAdded: true }
    ];
    deps.certificatePolicyService.validateCertificateRequest.mockResolvedValue({
      isValid: true,
      errors: [],
      resolvedCustomExtensions
    });

    await issue(
      storedRequest({
        enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
        csr: await buildCsrPem(),
        commonName: AD_NAME,
        altNames: [{ type: "dns_name", value: AD_NAME }],
        customExtensions: resolvedCustomExtensions
      })
    );

    expect(signInput().customExtensions).toEqual(resolvedCustomExtensions);
  });

  test("hands policy validation the extensions the issuer added, so it checks and returns them", async () => {
    const sidExtension = { oid: SID_OID, critical: false, value: "sid", issuerAdded: true };
    await issue(
      storedRequest({
        enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
        csr: await buildCsrPem(),
        commonName: AD_NAME,
        altNames: [{ type: "dns_name", value: AD_NAME }],
        customExtensions: [sidExtension]
      })
    );

    expect(deps.certificatePolicyService.validateCertificateRequest).toHaveBeenCalledWith(
      "policy-id",
      expect.anything(),
      expect.objectContaining({ issuerAddedExtensions: [sidExtension] })
    );
  });

  test("refuses an approved request whose computer SID the policy now denies", async () => {
    deps.certificatePolicyService.validateCertificateRequest.mockImplementation(
      async (_policyId: string, request: TCertificateRequest, options?: TPolicyValidationOptions) => {
        const { errors, extensions } = resolveCustomExtensions({
          rules: [{ oid: SID_OID, denied: ["S-1-5-21-*"] }],
          requestExtensions: request.customExtensions,
          issuerAddedExtensions: options?.issuerAddedExtensions
        });
        return { isValid: !errors.length, errors, resolvedCustomExtensions: extensions };
      }
    );
    deps.certificateRequestDAL.findById.mockResolvedValue(
      storedRequest({
        enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
        csr: await buildCsrPem(),
        commonName: AD_NAME,
        altNames: [{ type: "dns_name", value: AD_NAME }],
        customExtensions: [
          {
            oid: SID_OID,
            critical: false,
            value: encodeCustomExtensionValue(SID_OID, "S-1-5-21-1111111111-2222222222-3333333333-1105"),
            issuerAdded: true
          }
        ]
      })
    );
    const service = certificateApprovalServiceFactory(deps as unknown as TIssueCertificateFromApprovedRequestDeps);

    await expect(service.issueCertificate("request-id")).rejects.toThrow(/is denied by this policy/);
    expect(deps.internalCaService.signCertFromCa).not.toHaveBeenCalled();
  });

  test("refuses an approved Google Cloud CA Service request with a UPN name without queueing it", async () => {
    deps.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
      id: "ca-id",
      projectId: "project-id",
      externalCa: { id: "external-ca-id", type: CaType.GCP_CAS }
    });
    deps.certificateIssuanceQueue = { queueCertificateIssuance: vi.fn() };
    deps.certificateRequestDAL.findById.mockResolvedValue(
      storedRequest({
        ttl: "30d",
        commonName: "example.com",
        enrollmentType: EnrollmentType.API,
        altNames: [{ type: "upn", value: "alice@corp.example" }]
      })
    );
    const service = certificateApprovalServiceFactory(deps as unknown as TIssueCertificateFromApprovedRequestDeps);

    await expect(service.issueCertificate("request-id")).rejects.toThrow(
      "can't request a UPN subject alternative name from Google Cloud CA Service"
    );
    expect(deps.certificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
  });

  test.each([
    { caType: CaType.ADCS, checkedTtl: undefined },
    { caType: CaType.AWS_PCA, checkedTtl: "1y" }
  ])(
    "checks and queues an approved $caType request with no TTL with TTL $checkedTtl",
    async ({ caType, checkedTtl }) => {
      deps.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
        id: "ca-id",
        projectId: "project-id",
        externalCa: { id: "external-ca-id", type: caType }
      });
      deps.certificateIssuanceQueue = { queueCertificateIssuance: vi.fn() };
      deps.certificateRequestDAL.findById.mockResolvedValue(
        storedRequest({ ttl: null, commonName: "example.com", enrollmentType: EnrollmentType.API })
      );
      const service = certificateApprovalServiceFactory(deps as unknown as TIssueCertificateFromApprovedRequestDeps);

      await service.issueCertificate("request-id");

      expect(policyCheckedRequest().validity?.ttl).toBe(checkedTtl);
      expect(deps.certificateIssuanceQueue.queueCertificateIssuance).toHaveBeenCalledWith(
        expect.objectContaining({ ttl: checkedTtl })
      );
    }
  );

  describe("an approved request with validity dates", () => {
    const approvedAt = new Date("2027-01-01T00:00:00Z");

    beforeEach(() => {
      vi.useFakeTimers({ now: approvedAt, toFake: ["Date"] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    test("signs with a TTL worked out from the dates, not one stored at submission", async () => {
      await issue(
        storedRequest({
          csr: await buildCsrPem("service.example.com"),
          ttl: "7d",
          notBefore: approvedAt,
          notAfter: new Date("2027-01-31T00:00:00Z")
        })
      );

      expect(signInput().ttl).toBe("30d");
    });

    test("measures a request with only notAfter from approval, since that is when it is signed", async () => {
      await issue(
        storedRequest({
          csr: await buildCsrPem("service.example.com"),
          ttl: null,
          notAfter: new Date("2027-01-10T00:00:00Z")
        })
      );

      expect(signInput().ttl).toBe("9d");
    });

    test.each([
      ["with notBefore", { notBefore: new Date("2026-12-01T00:00:00Z") }],
      ["without notBefore", {}]
    ])("refuses a request whose notAfter passed while it waited for approval, %s", async (_label, dates) => {
      deps.certificateRequestDAL.findById.mockResolvedValue(
        storedRequest({
          csr: await buildCsrPem("service.example.com"),
          ttl: null,
          notAfter: new Date("2026-12-31T00:00:00Z"),
          ...dates
        })
      );
      const service = certificateApprovalServiceFactory(deps as unknown as TIssueCertificateFromApprovedRequestDeps);

      await expect(service.issueCertificate("request-id")).rejects.toThrow(
        "passed while the request was waiting for approval"
      );
      expect(deps.internalCaService.signCertFromCa).not.toHaveBeenCalled();
      expect(deps.certificateRequestDAL.updateById).toHaveBeenCalledWith(
        "request-id",
        expect.objectContaining({ status: CertificateRequestStatus.FAILED })
      );
    });

    test("checks and signs a CSR with only notBefore over the same span, from notBefore to now plus the TTL", async () => {
      const notBefore = new Date("2026-12-30T00:00:00Z");
      await issue(storedRequest({ csr: await buildCsrPem("service.example.com"), ttl: "30d", notBefore }));

      const validated = deps.certificatePolicyService.validateCertificateRequest.mock
        .calls[0][1] as TCertificateRequest;
      expect(validated.validity).toBeUndefined();
      expect(validated.notBefore).toEqual(notBefore);
      expect(validated.notAfter).toEqual(new Date("2027-01-31T00:00:00Z"));
      expect(signInput().notBefore).toBe("2026-12-30T00:00:00.000Z");
      expect(signInput().notAfter).toBe("2027-01-31T00:00:00.000Z");
    });
  });

  describe("checking a request without a CSR against the policy", () => {
    const validatedRequest = async (overrides: Record<string, unknown>) => {
      deps.certificateRequestDAL.findById.mockResolvedValue(
        storedRequest({ commonName: "app.example.com", ttl: "240h", ...overrides })
      );
      deps.internalCaService.issueCertFromCa.mockRejectedValue(SIGNING_STOPPED);
      const service = certificateApprovalServiceFactory(deps as unknown as TIssueCertificateFromApprovedRequestDeps);
      await expect(service.issueCertificate("request-id")).rejects.toThrow(SIGNING_STOPPED);
      return deps.certificatePolicyService.validateCertificateRequest.mock.calls[0][1] as TCertificateRequest;
    };

    test("checks the stored dates alone, since the policy refuses a TTL alongside them", async () => {
      const notAfter = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
      const request = await validatedRequest({ ttl: null, notAfter });

      expect(request.validity).toBeUndefined();
      expect(request.notAfter).toEqual(notAfter);
    });

    test("checks and signs a request with only notBefore from notBefore to now plus the TTL", async () => {
      vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z"), toFake: ["Date"] });
      try {
        const notBefore = new Date("2027-01-01T01:00:00Z");
        const request = await validatedRequest({ notBefore });

        expect(request.validity).toBeUndefined();
        expect(request.notBefore).toEqual(notBefore);
        expect(request.notAfter).toEqual(new Date("2027-01-11T00:00:00Z"));
        const signed = deps.internalCaService.issueCertFromCa.mock.calls[0][0] as {
          notBefore?: unknown;
          notAfter?: unknown;
        };
        expect(new Date(signed.notBefore as string)).toEqual(notBefore);
        expect(new Date(signed.notAfter as string)).toEqual(new Date("2027-01-11T00:00:00Z"));
      } finally {
        vi.useRealTimers();
      }
    });

    test("checks the TTL when the request has no dates", async () => {
      const request = await validatedRequest({});

      expect(request.validity).toEqual({ ttl: "240h" });
      expect(request.notAfter).toBeUndefined();
    });
  });

  describe("persisting the issued certificate", () => {
    const issuanceTx = { isTransaction: true };

    const persistApproved = async (
      request: Record<string, unknown>,
      renewalOfCertificateId?: string,
      oldCertificate: Record<string, unknown> = { id: "cert-old", orderId: null, deletedAt: null }
    ) => {
      deps.certificateDAL = {
        primaryNode: vi.fn(),
        updateById: vi.fn(),
        findById: vi.fn().mockResolvedValue(oldCertificate),
        findByIdForUpdate: vi.fn().mockResolvedValue(oldCertificate)
      };
      deps.resourceMetadataDAL = { find: vi.fn().mockResolvedValue([]), insertMany: vi.fn() };
      deps.certificateSyncDAL = { findPkiSyncIdsByCertificateId: vi.fn().mockResolvedValue([]), primaryNode: vi.fn() };
      deps.certificateAlertEventEmitter = { emit: vi.fn() };
      deps.internalCaService.signCertFromCa.mockImplementation(
        async ({ onPersisted }: { onPersisted: (cert: unknown, tx: unknown) => Promise<void> }) => {
          await onPersisted({ id: "cert-new", notAfter: new Date(Date.now() + 86400000) }, issuanceTx);
          throw SIGNING_STOPPED;
        }
      );
      await issue(request, renewalOfCertificateId);
    };

    test("links an approved Microsoft Autoenrollment renewal to the certificate it replaces", async () => {
      await persistApproved(
        storedRequest({
          enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
          csr: await buildCsrPem(),
          commonName: AD_NAME,
          altNames: [{ type: "dns_name", value: AD_NAME }],
          renewedFromCertificateId: "cert-old"
        })
      );

      expect(deps.certificateDAL.updateById).toHaveBeenCalledWith(
        "cert-new",
        expect.objectContaining({ renewedFromCertificateId: "cert-old" }),
        issuanceTx
      );
      expect(deps.certificateDAL.updateById).toHaveBeenCalledWith(
        "cert-old",
        { renewedByCertificateId: "cert-new" },
        issuanceTx
      );
    });

    test("links an approved re-enrollment to the certificate its approval request names", async () => {
      await persistApproved(
        storedRequest({
          enrollmentType: EnrollmentType.EST,
          csr: await buildCsrPem("device.example.com"),
          renewedFromCertificateId: null
        }),
        "cert-old"
      );

      expect(deps.certificateDAL.findByIdForUpdate).toHaveBeenCalledWith("cert-old", issuanceTx);
      expect(deps.certificateDAL.updateById).toHaveBeenCalledWith(
        "cert-old",
        { renewedByCertificateId: "cert-new" },
        issuanceTx
      );
      expect(deps.certificateSyncDAL.findPkiSyncIdsByCertificateId).toHaveBeenCalledWith("cert-old", issuanceTx);
      expect(deps.resourceMetadataDAL.find).toHaveBeenCalledWith({ certificateId: "cert-old" }, { tx: issuanceTx });
    });

    test("doesn't link an approved re-enrollment to a certificate revoked while it was being signed", async () => {
      const activeCertificate = { id: "cert-old", orderId: null, deletedAt: null, status: CertStatus.ACTIVE };
      deps.certificateDAL = {
        primaryNode: vi.fn(),
        updateById: vi.fn(),
        findById: vi.fn().mockResolvedValue(activeCertificate),
        findByIdForUpdate: vi.fn().mockResolvedValue({
          ...activeCertificate,
          commonName: "device.example.com",
          serialNumber: "01",
          status: CertStatus.REVOKED,
          revokedAt: new Date("2026-11-28T09:15:00.000Z")
        })
      };
      deps.resourceMetadataDAL = { find: vi.fn().mockResolvedValue([]), insertMany: vi.fn() };
      deps.certificateSyncDAL = { findPkiSyncIdsByCertificateId: vi.fn().mockResolvedValue([]), primaryNode: vi.fn() };
      deps.certificateAlertEventEmitter = { emit: vi.fn() };
      deps.internalCaService.signCertFromCa.mockImplementation(
        async ({ onPersisted }: { onPersisted: (cert: unknown, tx: unknown) => Promise<void> }) => {
          await onPersisted({ id: "cert-new", notAfter: new Date(Date.now() + 86400000) }, issuanceTx);
        }
      );
      deps.certificateRequestDAL.findById.mockResolvedValue(
        storedRequest({
          enrollmentType: EnrollmentType.EST,
          csr: await buildCsrPem("device.example.com"),
          renewedFromCertificateId: null
        })
      );
      const service = certificateApprovalServiceFactory(deps as unknown as TIssueCertificateFromApprovedRequestDeps);

      await expect(service.issueCertificate("request-id", "cert-old")).rejects.toThrow(
        "Certificate 'device.example.com' was revoked on 2026-11-28T09:15:00.000Z. It can no longer be renewed."
      );

      expect(deps.certificateDAL.findByIdForUpdate).toHaveBeenCalledWith("cert-old", issuanceTx);
      expect(deps.certificateDAL.updateById).not.toHaveBeenCalledWith("cert-old", expect.anything(), expect.anything());
    });

    test("links an approved re-enrollment to a certificate that expired while it waited", async () => {
      await persistApproved(
        storedRequest({
          enrollmentType: EnrollmentType.SCEP,
          csr: await buildCsrPem("device.example.com"),
          renewedFromCertificateId: null
        }),
        "cert-old",
        {
          id: "cert-old",
          orderId: null,
          deletedAt: null,
          status: CertStatus.ACTIVE,
          notAfter: new Date(Date.now() - 86400000)
        }
      );

      expect(deps.certificateDAL.updateById).toHaveBeenCalledWith(
        "cert-old",
        { renewedByCertificateId: "cert-new" },
        issuanceTx
      );
    });

    test("leaves an approved request that is not a linked renewal unlinked", async () => {
      await persistApproved(
        storedRequest({
          enrollmentType: EnrollmentType.API,
          csr: await buildCsrPem("service.example.com"),
          renewedFromCertificateId: null
        })
      );

      expect(deps.certificateDAL.updateById).toHaveBeenCalledWith(
        "cert-new",
        expect.not.objectContaining({ renewedFromCertificateId: expect.any(String) as string }),
        issuanceTx
      );
      expect(deps.certificateDAL.updateById).not.toHaveBeenCalledWith("cert-old", expect.anything(), expect.anything());
    });
  });

  describe("signature algorithm checked against the policy", () => {
    const validatedSignatureAlgorithm = () => policyCheckedRequest().signatureAlgorithm;

    test("checks the signature algorithm resolved for the CA when the request was submitted, as direct signing does", async () => {
      await issue(
        storedRequest({
          enrollmentType: EnrollmentType.API,
          csr: await buildCsrPem("service.example.com"),
          signatureAlgorithm: "ECDSA-SHA384"
        })
      );

      expect(validatedSignatureAlgorithm()).toBe("ECDSA-SHA384");
    });

    test("falls back to the request's own signature algorithm when none was stored", async () => {
      await issue(storedRequest({ enrollmentType: EnrollmentType.API, csr: await buildCsrPem("service.example.com") }));

      expect(validatedSignatureAlgorithm()).toBe("RSA-SHA256");
    });
  });

  describe("pre-sign check for the enrollment method", () => {
    const preSignCheck = vi.fn();

    const issueWithCheck = (request: Record<string, unknown>) => {
      deps.certificateRequestDAL.findById.mockResolvedValue(request);
      return certificateApprovalServiceFactory({
        ...deps,
        enrollmentPreSignHooks: { [EnrollmentType.MICROSOFT_AUTOENROLLMENT]: preSignCheck }
      } as unknown as TIssueCertificateFromApprovedRequestDeps).issueCertificate("request-id");
    };

    beforeEach(() => {
      preSignCheck.mockReset();
    });

    test("runs the check with the stored request before signing it", async () => {
      const request = storedRequest({
        enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
        csr: await buildCsrPem(),
        commonName: AD_NAME,
        altNames: [{ type: "dns_name", value: AD_NAME }]
      });

      await expect(issueWithCheck(request)).rejects.toThrow(SIGNING_STOPPED);

      expect(preSignCheck).toHaveBeenCalledWith(request);
      expect(preSignCheck.mock.invocationCallOrder[0]).toBeLessThan(
        deps.internalCaService.signCertFromCa.mock.invocationCallOrder[0]
      );
    });

    test("fails the request with the check's reason instead of signing it", async () => {
      preSignCheck.mockRejectedValue(
        new Error("Computer LAPTOP01$ was disabled in Active Directory after the request was submitted.")
      );

      await expect(
        issueWithCheck(
          storedRequest({
            enrollmentType: EnrollmentType.MICROSOFT_AUTOENROLLMENT,
            csr: await buildCsrPem(),
            commonName: AD_NAME,
            altNames: [{ type: "dns_name", value: AD_NAME }]
          })
        )
      ).rejects.toThrow("was disabled in Active Directory");

      expect(deps.internalCaService.signCertFromCa).not.toHaveBeenCalled();
      expect(deps.certificateRequestDAL.updateById).toHaveBeenCalledWith("request-id", {
        status: CertificateRequestStatus.FAILED,
        errorMessage: "Computer LAPTOP01$ was disabled in Active Directory after the request was submitted."
      });
    });

    test("does not run another method's check", async () => {
      await expect(
        issueWithCheck(
          storedRequest({ enrollmentType: EnrollmentType.API, csr: await buildCsrPem("service.example.com") })
        )
      ).rejects.toThrow(SIGNING_STOPPED);

      expect(preSignCheck).not.toHaveBeenCalled();
    });
  });

  test("keeps the request's own subject for an approved request from another enrollment method", async () => {
    await issue(
      storedRequest({
        enrollmentType: EnrollmentType.API,
        csr: await buildCsrPem("service.example.com"),
        commonName: AD_NAME
      })
    );

    expect(signInput().subjectOverride?.toString()).toContain("CN=service.example.com");
    expect(signInput().altNames).toBeUndefined();
    expect(signInput().altNameEntries).toBeUndefined();
  });
});

const stubDeps = () => {
  const stubs = new Map<string, unknown>();
  return new Proxy({} as Record<string, unknown>, {
    get: (_target, property: string) => {
      if (!stubs.has(property)) stubs.set(property, vi.fn());
      return stubs.get(property);
    }
  });
};

describe("issueCertificate after an approval", () => {
  it("reads the request from the primary, where approval just set it pending", async () => {
    const primary = { isPrimary: true };
    const replicaRequest = { id: "request-1", status: CertificateRequestStatus.PENDING_APPROVAL };
    const certificateRequestDAL = {
      findById: vi.fn(async (_id: string, tx?: unknown) =>
        tx === primary ? { ...replicaRequest, status: CertificateRequestStatus.PENDING } : replicaRequest
      ),
      updateById: vi.fn()
    };
    const service = certificateApprovalServiceFactory({
      ...stubDeps(),
      certificateRequestDAL,
      certificateDAL: { primaryNode: vi.fn().mockReturnValue(primary) }
    } as unknown as Parameters<typeof certificateApprovalServiceFactory>[0]);

    await expect(service.issueCertificate("request-1")).rejects.toThrow("Certificate request is missing profile ID");

    expect(certificateRequestDAL.findById).toHaveBeenCalledWith("request-1", primary);
  });
});

describe("issueCertificate for an approved re-enrollment", () => {
  it("fails the request when the certificate it renews was deleted while it waited", async () => {
    const primary = { isPrimary: true };
    const certificateRequestDAL = {
      findById: vi.fn(async () => ({
        id: "request-1",
        profileId: "profile-1",
        status: CertificateRequestStatus.PENDING
      })),
      updateById: vi.fn()
    };
    const certificateDAL = {
      primaryNode: vi.fn().mockReturnValue(primary),
      findById: vi.fn(async () => ({
        id: "original-1",
        commonName: "device.example.com",
        serialNumber: "01",
        deletedAt: new Date("2026-11-20T00:00:00.000Z")
      }))
    };
    const internalCaService = { signCertFromCa: vi.fn() };
    const service = certificateApprovalServiceFactory({
      ...stubDeps(),
      certificateRequestDAL,
      certificateDAL,
      internalCaService
    } as unknown as Parameters<typeof certificateApprovalServiceFactory>[0]);

    await expect(service.issueCertificate("request-1", "original-1")).rejects.toThrow(
      "Certificate 'device.example.com' was deleted on 2026-11-20T00:00:00.000Z. It can no longer be renewed or changed."
    );

    expect(certificateDAL.findById).toHaveBeenCalledWith("original-1", primary);
    expect(internalCaService.signCertFromCa).not.toHaveBeenCalled();
    expect(certificateRequestDAL.updateById).toHaveBeenLastCalledWith(
      "request-1",
      expect.objectContaining({ status: CertificateRequestStatus.FAILED })
    );
  });

  it("fails the request when the certificate it renews was revoked while it waited", async () => {
    const primary = { isPrimary: true };
    const certificateRequestDAL = {
      findById: vi.fn(async () => ({
        id: "request-1",
        profileId: "profile-1",
        status: CertificateRequestStatus.PENDING
      })),
      updateById: vi.fn()
    };
    const certificateDAL = {
      primaryNode: vi.fn().mockReturnValue(primary),
      findById: vi.fn(async () => ({
        id: "original-1",
        commonName: "device.example.com",
        serialNumber: "01",
        deletedAt: null,
        status: CertStatus.REVOKED,
        revokedAt: new Date("2026-11-28T09:15:00.000Z")
      }))
    };
    const internalCaService = { signCertFromCa: vi.fn() };
    const service = certificateApprovalServiceFactory({
      ...stubDeps(),
      certificateRequestDAL,
      certificateDAL,
      internalCaService
    } as unknown as Parameters<typeof certificateApprovalServiceFactory>[0]);

    const refusal =
      "Certificate 'device.example.com' was revoked on 2026-11-28T09:15:00.000Z. It can no longer be renewed.";
    await expect(service.issueCertificate("request-1", "original-1")).rejects.toThrow(refusal);

    expect(certificateDAL.findById).toHaveBeenCalledWith("original-1", primary);
    expect(internalCaService.signCertFromCa).not.toHaveBeenCalled();
    expect(certificateRequestDAL.updateById).toHaveBeenLastCalledWith("request-1", {
      status: CertificateRequestStatus.FAILED,
      errorMessage: refusal
    });
  });
});
