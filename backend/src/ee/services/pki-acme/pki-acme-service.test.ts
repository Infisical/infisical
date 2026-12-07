import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { getPqcCrypto, initializePqcSupport } from "@app/lib/crypto/pqc";
import { verifyPqcOpenSSLAvailability } from "@app/lib/crypto/pqc/pqc-openssl";
import { findCompositeCaSignatureAlgorithm } from "@app/services/certificate-common/certificate-utils";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { AcmeBadCSRError } from "./pki-acme-errors";
import { AcmeIdentifierType, AcmeOrderStatus } from "./pki-acme-schemas";
import { pkiAcmeServiceFactory } from "./pki-acme-service";

const EC_ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const COMPOSITE_ALGORITHM = { name: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512 };

const buildCsr = async (keys: CryptoKeyPair, signingAlgorithm: Algorithm) =>
  (
    await x509.Pkcs10CertificateRequestGenerator.create({ name: "CN=web.example.com", keys, signingAlgorithm })
  ).toString("pem");

describe("finalizeAcmeOrder", () => {
  const approvalPolicyService = { matchPolicy: vi.fn() };
  const certificatePolicyService = { validateCertificateRequest: vi.fn() };
  const resolveCsrSignatureAlgorithm = vi.fn(
    async ({ keyAlgorithm, csrSignatureAlgorithm }: { keyAlgorithm: string; csrSignatureAlgorithm?: string }) =>
      findCompositeCaSignatureAlgorithm(keyAlgorithm) ?? csrSignatureAlgorithm
  );
  const findProfile = vi.fn();
  const findCa = vi.fn();
  const classicalCa = {
    id: "ca-id",
    name: "ec-ca",
    projectId: "project-id",
    externalCa: null,
    internalCa: { keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 }
  };
  const webProfile = { id: "profile-id", slug: "web", projectId: "project-id", caId: "ca-id" };
  let service: ReturnType<typeof pkiAcmeServiceFactory>;

  let isPqcOpensslAvailable = false;

  beforeAll(async () => {
    await initializePqcSupport();
    isPqcOpensslAvailable = await verifyPqcOpenSSLAvailability();

    service = pkiAcmeServiceFactory({
      certificateProfileDAL: {
        findByIdWithConfigs: findProfile,
        findByIdWithOwnerOrgId: vi.fn().mockResolvedValue({ ownerOrgId: "org-id" })
      },
      acmeOrderDAL: {
        findByAccountAndOrderIdWithAuthorizations: vi.fn().mockResolvedValue({
          id: "order-id",
          status: AcmeOrderStatus.Ready,
          authorizations: [{ identifierType: AcmeIdentifierType.DNS, identifierValue: "web.example.com" }]
        })
      },
      certificateAuthorityDAL: { findByIdWithAssociatedCa: findCa },
      certificatePolicyDAL: { findById: vi.fn().mockResolvedValue({ id: "policy-id" }) },
      approvalPolicyDAL: { findStepsByPolicyId: vi.fn().mockResolvedValue([]) },
      acmeAccountDAL: { findByProjectIdAndAccountId: vi.fn().mockResolvedValue({ id: "account-id" }) },
      auditLogService: { createCollapsedAuditLog: vi.fn() },
      approvalPolicyService,
      certificatePolicyService,
      caKeySourceService: { resolveCsrSignatureAlgorithm }
    } as unknown as Parameters<typeof pkiAcmeServiceFactory>[0]);
  });

  afterAll(() => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  });

  beforeEach(() => {
    approvalPolicyService.matchPolicy.mockReset();
    findProfile.mockResolvedValue(webProfile);
    findCa.mockResolvedValue(classicalCa);
    approvalPolicyService.matchPolicy.mockRejectedValue(new Error("approval policy lookup reached"));
  });

  const finalize = (csr: string) =>
    service.finalizeAcmeOrder({
      profileId: "profile-id",
      accountId: "account-id",
      orderId: "order-id",
      payload: { csr },
      auditLogInfo: {} as Parameters<typeof service.finalizeAcmeOrder>[0]["auditLogInfo"]
    });

  test("refuses a composite CSR on a classical CA with badCSR before looking for an approval policy", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const keys = (await getPqcCrypto().subtle.generateKey(COMPOSITE_ALGORITHM, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;

    const result = finalize(await buildCsr(keys, COMPOSITE_ALGORITHM));

    await expect(result).rejects.toBeInstanceOf(AcmeBadCSRError);
    await expect(result).rejects.toThrow("Only a composite certificate authority");
    await expect(result).rejects.not.toThrow("ec-ca");
    expect(approvalPolicyService.matchPolicy).not.toHaveBeenCalled();
  });

  test("lets an ECDSA CSR on a classical CA through to the approval policy lookup", async () => {
    const keys = (await webcrypto.subtle.generateKey(EC_ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;

    await expect(finalize(await buildCsr(keys, EC_ALGORITHM))).rejects.toThrow("approval policy lookup reached");
    expect(approvalPolicyService.matchPolicy).toHaveBeenCalled();
  });

  test("refuses a composite CSR held for approval with badCSR when the profile defaults to Key Encipherment", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    findCa.mockResolvedValue({
      ...classicalCa,
      name: "composite-ca",
      internalCa: { keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512 }
    });
    findProfile.mockResolvedValue({
      ...webProfile,
      certificatePolicyId: "policy-id",
      defaults: { keyUsages: ["key_encipherment"] }
    });
    approvalPolicyService.matchPolicy.mockResolvedValue({ id: "approval-policy-id" });
    const keys = (await getPqcCrypto().subtle.generateKey(COMPOSITE_ALGORITHM, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;

    const result = finalize(await buildCsr(keys, COMPOSITE_ALGORITHM));

    await expect(result).rejects.toBeInstanceOf(AcmeBadCSRError);
    await expect(result).rejects.toThrow("key_encipherment");
  });

  test("checks a CSR held for approval against the signature algorithm the CA key source requires", async () => {
    findProfile.mockResolvedValue({ ...webProfile, certificatePolicyId: "policy-id", defaults: null });
    approvalPolicyService.matchPolicy.mockResolvedValue({ id: "approval-policy-id" });
    resolveCsrSignatureAlgorithm.mockResolvedValueOnce("ECDSA-SHA384");
    certificatePolicyService.validateCertificateRequest.mockRejectedValueOnce(new Error("policy validation reached"));
    const keys = (await webcrypto.subtle.generateKey(EC_ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;

    await expect(finalize(await buildCsr(keys, EC_ALGORITHM))).rejects.toThrow("policy validation reached");
    expect(resolveCsrSignatureAlgorithm).toHaveBeenCalledWith(expect.objectContaining({ caId: "ca-id" }));
    expect(certificatePolicyService.validateCertificateRequest).toHaveBeenCalledWith(
      "policy-id",
      expect.objectContaining({ signatureAlgorithm: "ECDSA-SHA384" }),
      expect.anything()
    );
  });
});
