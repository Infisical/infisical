import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { getPqcCrypto, initializePqcSupport } from "@app/lib/crypto/pqc";
import { verifyPqcOpenSSLAvailability } from "@app/lib/crypto/pqc/pqc-openssl";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { EnrollmentType } from "@app/services/certificate-profile/certificate-profile-types";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { parseScepMessage } from "./pki-scep-message-parser";
import { pkiScepServiceFactory } from "./pki-scep-service";
import { ScepMessageType } from "./pki-scep-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ isCloud: false }) }));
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

const EC_ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const COMPOSITE_ALGORITHM = { name: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512 };

const buildCsrDer = async (keys: CryptoKeyPair, signingAlgorithm: Algorithm) =>
  Buffer.from(
    (await x509.Pkcs10CertificateRequestGenerator.create({ name: "CN=device-1", keys, signingAlgorithm })).rawData
  );

describe("SCEP enrollment on an external CA", () => {
  const certificateRequestService = { createCertificateRequest: vi.fn() };
  const certificateIssuanceQueue = { queueCertificateIssuance: vi.fn() };
  const findCaWithAssociatedCa = vi.fn();
  let service: ReturnType<typeof pkiScepServiceFactory>;

  let isPqcOpensslAvailable = false;

  beforeAll(async () => {
    await initializePqcSupport();
    isPqcOpensslAvailable = await verifyPqcOpenSSLAvailability();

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
        findByIdWithAssociatedCa: findCaWithAssociatedCa
      },
      scepEnrollmentConfigDAL: {
        findById: vi.fn().mockResolvedValue({ id: "scep-config-id", raCertificate: raCert.toString("pem") })
      },
      projectDAL: { findOne: vi.fn().mockResolvedValue({ id: "project-id", orgId: "org-id" }) },
      licenseService: { getPlan: vi.fn().mockResolvedValue({ has: () => true }) },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-id") },
      kmsKeyService: { decryptWithKmsKey: vi.fn().mockResolvedValue(async () => Buffer.from("ra-key")) },
      certificatePolicyDAL: { findById: vi.fn().mockResolvedValue({ validity: { max: "90d" } }) },
      approvalPolicyService: { matchPolicy: vi.fn().mockResolvedValue(null) },
      certificatePolicyService: {
        validateCertificateRequest: vi.fn().mockResolvedValue({ isValid: true, errors: [] })
      },
      certificateRequestService,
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
    findCaWithAssociatedCa.mockReset().mockResolvedValue({
      id: "ca-id",
      name: "digicert-ca",
      projectId: "project-id",
      externalCa: { type: CaType.DIGICERT }
    });
  });

  const enroll = (csr: Buffer) => {
    vi.mocked(parseScepMessage).mockReturnValue({
      messageType: ScepMessageType.PKCSReq,
      csr,
      transactionId: "transaction-id",
      senderNonce: Buffer.alloc(16),
      signerCertDer: Buffer.alloc(0)
    } as unknown as ReturnType<typeof parseScepMessage>);
    return service.handlePkiOperation({ profileId: "profile-id", message: Buffer.alloc(0), clientIp: "10.0.0.1" });
  };

  test("refuses a composite CSR before creating or queueing a request", async ({ skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const keys = (await getPqcCrypto().subtle.generateKey(COMPOSITE_ALGORITHM, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;

    const refusal = enroll(await buildCsrDer(keys, COMPOSITE_ALGORITHM));
    await expect(refusal).rejects.toThrow("this profile's certificate authority");
    await expect(refusal).rejects.not.toThrow("digicert-ca");
    expect(certificateRequestService.createCertificateRequest).not.toHaveBeenCalled();
    expect(certificateIssuanceQueue.queueCertificateIssuance).not.toHaveBeenCalled();
  });

  test("queues an ECDSA CSR for the external CA", async () => {
    const keys = (await webcrypto.subtle.generateKey(EC_ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;

    await enroll(await buildCsrDer(keys, EC_ALGORITHM)).catch(() => undefined);

    expect(certificateIssuanceQueue.queueCertificateIssuance).toHaveBeenCalledWith(
      expect.objectContaining({ caId: "ca-id", commonName: "device-1" })
    );
  });

  test("refuses requests for a profile whose CA can no longer serve SCEP", async () => {
    findCaWithAssociatedCa.mockResolvedValue({
      id: "ca-id",
      name: "composite-ca",
      projectId: "project-id",
      internalCa: { keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512, activeCaCertId: "ca-cert-id" }
    });
    const keys = (await webcrypto.subtle.generateKey(EC_ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;

    const refusal = enroll(await buildCsrDer(keys, EC_ALGORITHM));
    await expect(refusal).rejects.toThrow("SCEP enrollment is not available for this profile.");
    await expect(refusal).rejects.not.toThrow("composite-ca");
    expect(certificateRequestService.createCertificateRequest).not.toHaveBeenCalled();
  });
});
