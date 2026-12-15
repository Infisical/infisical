import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { getPqcCrypto, initializePqcSupport } from "@app/lib/crypto/pqc";
import { verifyPqcOpenSSLAvailability } from "@app/lib/crypto/pqc/pqc-openssl";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { kmipServiceFactory } from "./kmip-service";

const EC_ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };

const generateEcKeys = () =>
  webcrypto.subtle.generateKey(EC_ALGORITHM, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

const buildCsr = (keys: CryptoKeyPair, signingAlgorithm: Algorithm) =>
  x509.Pkcs10CertificateRequestGenerator.create({ name: "CN=kmip-client", keys, signingAlgorithm });

describe("createKmipClientCertificate with a CSR", () => {
  let service: ReturnType<typeof kmipServiceFactory>;
  const kmipClientCertificateDAL = { create: vi.fn() };

  let isPqcOpensslAvailable = false;

  beforeAll(async () => {
    await initializePqcSupport();
    isPqcOpensslAvailable = await verifyPqcOpenSSLAvailability();

    const caKeys = await generateEcKeys();
    const caCert = await x509.X509CertificateGenerator.createSelfSigned({
      name: "CN=KMIP Client CA",
      serialNumber: "01",
      notBefore: new Date(Date.now() - 60 * 1000),
      notAfter: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      signingAlgorithm: EC_ALGORITHM,
      keys: caKeys,
      extensions: [new x509.BasicConstraintsExtension(true, undefined, true)]
    });
    const caCertDer = Buffer.from(caCert.rawData);
    const caPrivateKeyDer = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", caKeys.privateKey));

    service = kmipServiceFactory({
      kmipClientDAL: { findById: vi.fn().mockResolvedValue({ id: "client-id", projectId: "project-id" }) },
      kmipClientCertificateDAL,
      licenseService: { getPlan: vi.fn().mockResolvedValue({ has: () => true }) },
      kmsPermissionService: { getKmsPermission: vi.fn().mockResolvedValue({ assert: vi.fn() }) },
      kmsDataKeyService: {
        createCipherPairWithDataKey: vi.fn().mockResolvedValue({
          encryptor: vi.fn(),
          decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
        })
      },
      kmipOrgConfigDAL: {
        transaction: (callback: (tx: string) => unknown) => callback("tx"),
        findOne: vi.fn().mockResolvedValue({
          caKeyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
          encryptedRootCaCertificate: caCertDer,
          encryptedServerIntermediateCaCertificate: caCertDer,
          encryptedClientIntermediateCaCertificate: caCertDer,
          encryptedClientIntermediateCaPrivateKey: caPrivateKeyDer
        })
      }
    } as unknown as Parameters<typeof kmipServiceFactory>[0]);
  });

  afterAll(() => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  });

  beforeEach(() => {
    kmipClientCertificateDAL.create.mockReset();
  });

  const issue = (csr: x509.Pkcs10CertificateRequest) =>
    service.createKmipClientCertificate({
      actor: { org: { id: "org-id" } } as Parameters<typeof service.createKmipClientCertificate>[0]["actor"],
      clientId: "client-id",
      ttl: "1d",
      csr: csr.toString("pem")
    });

  test("refuses a composite CSR and issues nothing", async ({ skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const compositeAlgorithm = { name: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512 };
    const compositeKeys = (await getPqcCrypto().subtle.generateKey(compositeAlgorithm, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;

    await expect(issue(await buildCsr(compositeKeys, compositeAlgorithm))).rejects.toThrow(
      "KMIP client certificates can't use composite MLDSA65-ECDSA-P256-SHA512 keys"
    );
    expect(kmipClientCertificateDAL.create).not.toHaveBeenCalled();
  });

  test("issues a certificate for an ML-DSA-65 CSR", async ({ skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const mlDsaAlgorithm = { name: CertKeyAlgorithm.ML_DSA_65 };
    const mlDsaKeys = (await getPqcCrypto().subtle.generateKey(mlDsaAlgorithm, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;

    const result = await issue(await buildCsr(mlDsaKeys, mlDsaAlgorithm));

    expect(result.certificate).toContain("BEGIN CERTIFICATE");
    expect(kmipClientCertificateDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ keyAlgorithm: CertKeyAlgorithm.ML_DSA_65 })
    );
  });

  test("issues a certificate for an ECDSA CSR", async () => {
    const result = await issue(await buildCsr(await generateEcKeys(), EC_ALGORITHM));

    expect(result.certificate).toContain("BEGIN CERTIFICATE");
    expect(kmipClientCertificateDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 })
    );
  });
});
