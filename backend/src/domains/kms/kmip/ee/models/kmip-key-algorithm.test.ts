import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipKeyAlgorithm } from "./kmip-key-algorithm";

describe("KmipKeyAlgorithm.ALLOWED", () => {
  test("should offer RSA, ECDSA and ML-DSA but no composite algorithm", () => {
    expect(KmipKeyAlgorithm.ALLOWED).toEqual(
      expect.arrayContaining([CertKeyAlgorithm.RSA_2048, CertKeyAlgorithm.ECDSA_P384, CertKeyAlgorithm.ML_DSA_65])
    );
    expect(KmipKeyAlgorithm.ALLOWED).not.toContain(CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512);
    expect(KmipKeyAlgorithm.ALLOWED.some((keyAlgorithm) => KmipKeyAlgorithm.isComposite(keyAlgorithm))).toBe(false);
  });
});

describe("KmipKeyAlgorithm.fromCsr", () => {
  test("should read the algorithm of the CSR's key", async () => {
    // Setup
    const algorithm = { name: "ECDSA", namedCurve: "P-384", hash: "SHA-384" };
    const keys = (await webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
    const csr = await x509.Pkcs10CertificateRequestGenerator.create({ keys, signingAlgorithm: algorithm });

    // Action
    const keyAlgorithm = KmipKeyAlgorithm.fromCsr(csr.toString("pem"));

    // Assert
    expect(keyAlgorithm.value).toBe(CertKeyAlgorithm.ECDSA_P384);
  });
});
