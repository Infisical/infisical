import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { BadRequestError } from "@app/lib/errors";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { AcmeRateLimitedError } from "./pki-acme-errors";
import { AcmeIdentifierType, AcmeOrderStatus } from "./pki-acme-schemas";
import { pkiAcmeServiceFactory } from "./pki-acme-service";

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), isCloud: true }) };
});
vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const ORG_ID = "org-1";
const CAP = 3;
const EC_ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };

const buildCsr = async () => {
  const keys = (await webcrypto.subtle.generateKey(EC_ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
  return (
    await x509.Pkcs10CertificateRequestGenerator.create({
      name: "CN=web.example.com",
      keys,
      signingAlgorithm: EC_ALGORITHM
    })
  ).toString("pem");
};

const capError = () => new BadRequestError({ name: "ResourceLimitExceeded", message: "Your organization hit a cap" });

describe("ACME finalize under the pending certificate request cap", () => {
  const approvalPolicyService = { matchPolicy: vi.fn(), createRequestFromPolicy: vi.fn() };
  const certificatePolicyService = { validateCertificateRequest: vi.fn() };
  const certificateV3Service = { signCertificateFromProfile: vi.fn() };
  const certificateRequestService = { createCertificateRequest: vi.fn() };
  const certificateRequestDAL = { create: vi.fn(), updateById: vi.fn(), countPendingInOrgTree: vi.fn() };
  const acmeOrderDAL = {
    findByAccountAndOrderIdWithAuthorizations: vi.fn(),
    findByIdForFinalization: vi.fn(),
    updateById: vi.fn(),
    transaction: vi.fn()
  };
  const findCa = vi.fn();
  const baseCa = { id: "ca-id", name: "ca", projectId: "project-id", externalCa: null, internalCa: null };
  const internalCa = { ...baseCa, internalCa: { keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 } };
  const externalCa = { ...baseCa, externalCa: { type: CaType.DIGICERT } };
  const profile = {
    id: "profile-id",
    slug: "web",
    projectId: "project-id",
    caId: "ca-id",
    certificatePolicyId: "policy-id",
    defaults: null
  };
  let csr: string;
  let service: ReturnType<typeof pkiAcmeServiceFactory>;

  const buildService = (pendingCap: number | null) => {
    const licenseService = new FakeLicenseService().setPlan(
      ORG_ID,
      pendingCap === null ? {} : { pkiPendingCertificateRequestsPerOrgLimit: pendingCap }
    );
    return pkiAcmeServiceFactory({
      certificateProfileDAL: {
        findByIdWithConfigs: async () => profile,
        findByIdWithOwnerOrgId: async () => ({ ownerOrgId: ORG_ID })
      },
      acmeOrderDAL,
      certificateAuthorityDAL: { findByIdWithAssociatedCa: findCa },
      certificatePolicyDAL: { findById: async () => ({ id: "policy-id" }) },
      approvalPolicyDAL: { findStepsByPolicyId: async () => [] },
      acmeAccountDAL: { findByProjectIdAndAccountId: async () => ({ id: "account-id" }) },
      auditLogService: { createCollapsedAuditLog: vi.fn() },
      pkiApplicationDAL: { findById: async () => null },
      projectDAL: { findById: async () => ({ id: "project-id", orgId: ORG_ID }) },
      certificateDAL: { countByApplication: async () => 0, countByProfileWithoutApplication: async () => 0 },
      caKeySourceService: { getRequiredSignatureAlgorithm: async () => undefined },
      approvalPolicyService,
      certificatePolicyService,
      certificateV3Service,
      certificateRequestService,
      certificateRequestDAL,
      licenseService
    } as unknown as Parameters<typeof pkiAcmeServiceFactory>[0]);
  };

  const finalize = () =>
    service.finalizeAcmeOrder({
      profileId: "profile-id",
      accountId: "account-id",
      orderId: "order-id",
      payload: { csr },
      auditLogInfo: {} as Parameters<typeof service.finalizeAcmeOrder>[0]["auditLogInfo"]
    });

  beforeEach(async () => {
    vi.clearAllMocks();
    csr ||= await buildCsr();
    const order = {
      id: "order-id",
      status: AcmeOrderStatus.Ready,
      expiresAt: new Date(Date.now() + 60_000),
      notBefore: null,
      notAfter: null,
      authorizations: [{ identifierType: AcmeIdentifierType.DNS, identifierValue: "web.example.com" }]
    };
    acmeOrderDAL.findByAccountAndOrderIdWithAuthorizations.mockResolvedValue(order);
    acmeOrderDAL.findByIdForFinalization.mockResolvedValue(order);
    acmeOrderDAL.transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => cb({}));
    certificatePolicyService.validateCertificateRequest.mockResolvedValue({ isValid: true, errors: [] });
    approvalPolicyService.matchPolicy.mockResolvedValue(null);
    certificateRequestDAL.countPendingInOrgTree.mockResolvedValue(CAP);
    certificateRequestService.createCertificateRequest.mockResolvedValue({ id: "request-id" });
    findCa.mockResolvedValue(internalCa);
    service = buildService(CAP);
  });

  test("maps a cap error from the direct signing path to the ACME rateLimited error", async () => {
    certificateV3Service.signCertificateFromProfile.mockRejectedValue(capError());

    await expect(finalize()).rejects.toBeInstanceOf(AcmeRateLimitedError);
    expect(certificateV3Service.signCertificateFromProfile).toHaveBeenCalledTimes(1);
  });

  test("maps a cap error from holding the request for approval to the ACME rateLimited error", async () => {
    approvalPolicyService.matchPolicy.mockResolvedValue({ id: "approval-policy-id" });

    await expect(finalize()).rejects.toBeInstanceOf(AcmeRateLimitedError);
    expect(certificateRequestDAL.countPendingInOrgTree).toHaveBeenCalledWith(ORG_ID, expect.anything());
    expect(certificateRequestDAL.create).not.toHaveBeenCalled();
    expect(approvalPolicyService.createRequestFromPolicy).not.toHaveBeenCalled();
  });

  test("refuses an external CA order at the pending request cap without creating a certificate request", async () => {
    findCa.mockResolvedValue(externalCa);

    const error = await finalize().catch((err: unknown) => err);

    expect(error).toBeInstanceOf(AcmeRateLimitedError);
    expect((error as Error).message).toContain(`maximum of ${CAP} pending certificate requests`);
    expect(certificateRequestService.createCertificateRequest).not.toHaveBeenCalled();
  });

  test("creates the external CA order's certificate request when under the pending request cap", async () => {
    findCa.mockResolvedValue(externalCa);
    certificateRequestDAL.countPendingInOrgTree.mockResolvedValue(CAP - 1);

    await finalize().catch((err: unknown) => err);

    expect(certificateRequestService.createCertificateRequest).toHaveBeenCalledTimes(1);
  });
});
