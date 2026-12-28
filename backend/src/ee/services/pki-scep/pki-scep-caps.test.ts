import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { EnrollmentType } from "@app/services/certificate-profile/certificate-profile-types";

import { parseScepMessage } from "./pki-scep-message-parser";
import { pkiScepServiceFactory } from "./pki-scep-service";
import { ScepMessageType } from "./pki-scep-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ isCloud: true }) }));
vi.mock("./pki-scep-message-parser", () => ({ parseScepMessage: vi.fn() }));
vi.mock("./challenge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./challenge")>()),
  getScepValidationHandler: () => ({
    validateRequest: async () => ({ allowed: true }),
    supportsPendingIssuance: true
  })
}));
vi.mock("@app/services/certificate-common/certificate-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/services/certificate-common/certificate-utils")>()),
  validateCertificateRequestLicense: vi.fn()
}));

const ORG_ID = "org-id";
const CAP = 3;
const EC_ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };

const buildCsrDer = async () => {
  const keys = (await webcrypto.subtle.generateKey(EC_ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
  return Buffer.from(
    (
      await x509.Pkcs10CertificateRequestGenerator.create({
        name: "CN=device-1",
        keys,
        signingAlgorithm: EC_ALGORITHM
      })
    ).rawData
  );
};

describe("SCEP external CA queued issuance under the pending certificate request cap", () => {
  const certificateRequestService = { createCertificateRequest: vi.fn() };
  const certificateIssuanceQueue = { queueCertificateIssuance: vi.fn() };
  const certificateRequestDAL = { countPendingInOrgTree: vi.fn() };
  let service: ReturnType<typeof pkiScepServiceFactory>;
  let csr: Buffer;

  beforeAll(async () => {
    csr = await buildCsrDer();
    const raKeys = (await webcrypto.subtle.generateKey(EC_ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
    const raCert = await x509.X509CertificateGenerator.createSelfSigned({
      name: "CN=SCEP RA",
      serialNumber: "01",
      notBefore: new Date(Date.now() - 60 * 1000),
      notAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
      signingAlgorithm: EC_ALGORITHM,
      keys: raKeys
    });

    service = pkiScepServiceFactory({
      certificateProfileDAL: {
        findByIdWithConfigs: vi.fn().mockResolvedValue({
          id: "profile-id",
          slug: "devices",
          projectId: "project-id",
          caId: "ca-id",
          certificatePolicyId: "policy-id",
          enrollmentType: EnrollmentType.SCEP,
          scepConfigId: "scep-config-id"
        })
      },
      certificateAuthorityDAL: {
        findByIdWithAssociatedCa: vi.fn().mockResolvedValue({
          id: "ca-id",
          name: "digicert-ca",
          projectId: "project-id",
          externalCa: { type: CaType.DIGICERT }
        })
      },
      scepEnrollmentConfigDAL: {
        findById: vi.fn().mockResolvedValue({ id: "scep-config-id", raCertificate: raCert.toString("pem") })
      },
      projectDAL: { findOne: vi.fn().mockResolvedValue({ id: "project-id", orgId: ORG_ID }) },
      licenseService: new FakeLicenseService().setPlan(ORG_ID, {
        pkiScep: true,
        pkiPendingCertificateRequestsPerOrgLimit: CAP
      }),
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-id") },
      kmsKeyService: { decryptWithKmsKey: vi.fn().mockResolvedValue(async () => Buffer.from("ra-key")) },
      certificatePolicyDAL: { findById: vi.fn().mockResolvedValue({ validity: { max: "90d" } }) },
      approvalPolicyService: { matchPolicy: vi.fn().mockResolvedValue(null) },
      certificatePolicyService: {
        validateCertificateRequest: vi.fn().mockResolvedValue({ isValid: true, errors: [] })
      },
      certificateRequestService,
      certificateRequestDAL,
      certificateIssuanceQueue,
      scepTransactionDAL: { createIfAbsent: vi.fn() },
      auditLogService: { createAuditLog: vi.fn(), createCollapsedAuditLog: vi.fn() }
    } as unknown as Parameters<typeof pkiScepServiceFactory>[0]);
  });

  afterAll(() => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  });

  beforeEach(() => {
    certificateRequestService.createCertificateRequest.mockReset().mockResolvedValue({ id: "request-id" });
    certificateIssuanceQueue.queueCertificateIssuance.mockReset();
    certificateRequestDAL.countPendingInOrgTree.mockReset();
  });

  const enroll = () => {
    vi.mocked(parseScepMessage).mockReturnValue({
      messageType: ScepMessageType.PKCSReq,
      csr,
      transactionId: "transaction-id",
      senderNonce: Buffer.alloc(16),
      signerCertDer: Buffer.alloc(0)
    } as unknown as ReturnType<typeof parseScepMessage>);
    return service.handlePkiOperation({ profileId: "profile-id", message: Buffer.alloc(0), clientIp: "10.0.0.1" });
  };

  test("refuses the enrollment at the cap with no certificate request row and no queue job", async () => {
    certificateRequestDAL.countPendingInOrgTree.mockResolvedValue(CAP);

    const error = await enroll().catch((err: unknown) => err);

    expect((error as { name?: string }).name).toBe("ResourceLimitExceeded");
    expect(certificateRequestDAL.countPendingInOrgTree).toHaveBeenCalledWith(ORG_ID, undefined);
    expect(certificateRequestService.createCertificateRequest).not.toHaveBeenCalled();
    expect(certificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
  });

  test("creates the request and queues issuance when one slot is left under the cap", async () => {
    certificateRequestDAL.countPendingInOrgTree.mockResolvedValue(CAP - 1);

    await enroll().catch(() => undefined);

    expect(certificateRequestService.createCertificateRequest).toHaveBeenCalledTimes(1);
    expect(certificateIssuanceQueue.queueCertificateIssuance).toHaveBeenCalledTimes(1);
  });
});
