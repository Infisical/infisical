import * as x509 from "@peculiar/x509";

import {
  COMPOSITE_COMBINATIONS,
  isCompositeAlgorithm,
  pqcOidToName,
  resolveSpkiPqcAlgorithm
} from "@app/lib/crypto/pqc";
import { BadRequestError } from "@app/lib/errors";
import { CertKeyAlgorithm, CertSignatureAlgorithm } from "@app/services/certificate/certificate-types";

export const parseCsr = (csr: string): x509.Pkcs10CertificateRequest => {
  try {
    return new x509.Pkcs10CertificateRequest(csr);
  } catch {
    throw new BadRequestError({
      message: "The certificate signing request could not be parsed. Supply a PEM-encoded PKCS#10 request."
    });
  }
};

export const resolvePublicKeyAlgorithmName = (publicKey: x509.PublicKey): string =>
  resolveSpkiPqcAlgorithm(publicKey.rawData) ?? pqcOidToName(publicKey.algorithm.name) ?? publicKey.algorithm.name;

/**
 * Extracts the key algorithm and signature algorithm from a CSR
 * @param csr - The CSR in PEM format
 * @returns Object containing keyAlgorithm and signatureAlgorithm
 */
export const extractAlgorithmsFromCSR = (csr: string) => {
  const csrObj = parseCsr(csr);

  // Extract key algorithm from public key
  const { publicKey } = csrObj;
  const publicKeyAlgorithmName = resolvePublicKeyAlgorithmName(publicKey);
  let keyAlgorithm: CertKeyAlgorithm;

  if (publicKeyAlgorithmName === "RSASSA-PKCS1-v1_5") {
    const rsaPublicKey = publicKey as unknown as { algorithm: { modulusLength: number } };
    const keySize = rsaPublicKey.algorithm.modulusLength;
    switch (keySize) {
      case 2048:
        keyAlgorithm = CertKeyAlgorithm.RSA_2048;
        break;
      case 3072:
        keyAlgorithm = CertKeyAlgorithm.RSA_3072;
        break;
      case 4096:
        keyAlgorithm = CertKeyAlgorithm.RSA_4096;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported RSA key size in CSR: ${keySize}. Supported: 2048, 3072, 4096`
        });
    }
  } else if (publicKeyAlgorithmName === "ECDSA") {
    const ecPublicKey = publicKey as unknown as { algorithm: { namedCurve: string } };
    const { namedCurve } = ecPublicKey.algorithm;
    switch (namedCurve) {
      case "P-256":
        keyAlgorithm = CertKeyAlgorithm.ECDSA_P256;
        break;
      case "P-384":
        keyAlgorithm = CertKeyAlgorithm.ECDSA_P384;
        break;
      case "P-521":
        keyAlgorithm = CertKeyAlgorithm.ECDSA_P521;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported ECDSA curve in CSR: ${namedCurve}. Supported: P-256, P-384, P-521`
        });
    }
  } else if (publicKeyAlgorithmName.startsWith("ML-DSA")) {
    switch (publicKeyAlgorithmName) {
      case "ML-DSA-44":
        keyAlgorithm = CertKeyAlgorithm.ML_DSA_44;
        break;
      case "ML-DSA-65":
        keyAlgorithm = CertKeyAlgorithm.ML_DSA_65;
        break;
      case "ML-DSA-87":
        keyAlgorithm = CertKeyAlgorithm.ML_DSA_87;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported ML-DSA variant in CSR: ${publicKeyAlgorithmName}. Supported: ML-DSA-44, ML-DSA-65, ML-DSA-87`
        });
    }
  } else if (publicKeyAlgorithmName.startsWith("SLH-DSA")) {
    switch (publicKeyAlgorithmName) {
      case "SLH-DSA-SHA2-128f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_128F;
        break;
      case "SLH-DSA-SHA2-128s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_128S;
        break;
      case "SLH-DSA-SHA2-192f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_192F;
        break;
      case "SLH-DSA-SHA2-192s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_192S;
        break;
      case "SLH-DSA-SHA2-256f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_256F;
        break;
      case "SLH-DSA-SHA2-256s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_256S;
        break;
      case "SLH-DSA-SHAKE-128f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_128F;
        break;
      case "SLH-DSA-SHAKE-128s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_128S;
        break;
      case "SLH-DSA-SHAKE-192f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_192F;
        break;
      case "SLH-DSA-SHAKE-192s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_192S;
        break;
      case "SLH-DSA-SHAKE-256f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_256F;
        break;
      case "SLH-DSA-SHAKE-256s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_256S;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported SLH-DSA variant in CSR: ${publicKeyAlgorithmName}. Supported: SLH-DSA-SHA2-128f/s, SLH-DSA-SHA2-192f/s, SLH-DSA-SHA2-256f/s, SLH-DSA-SHAKE-128f/s, SLH-DSA-SHAKE-192f/s, SLH-DSA-SHAKE-256f/s`
        });
    }
  } else if (isCompositeAlgorithm(publicKeyAlgorithmName)) {
    keyAlgorithm = publicKeyAlgorithmName;
  } else {
    throw new BadRequestError({
      message: `Unsupported key algorithm in CSR: ${publicKeyAlgorithmName}. Supported: RSASSA-PKCS1-v1_5, ECDSA, ML-DSA, SLH-DSA, composite ML-DSA`
    });
  }

  const signatureAlgorithm = pqcOidToName(csrObj.signatureAlgorithm.name) ?? csrObj.signatureAlgorithm.name;
  const hashName = (csrObj.signatureAlgorithm as unknown as { hash?: { name: string } }).hash?.name;

  let normalizedSignatureAlg: CertSignatureAlgorithm;

  if (signatureAlgorithm === "RSASSA-PKCS1-v1_5") {
    switch (hashName) {
      case "SHA-256":
        normalizedSignatureAlg = CertSignatureAlgorithm.RSA_SHA256;
        break;
      case "SHA-384":
        normalizedSignatureAlg = CertSignatureAlgorithm.RSA_SHA384;
        break;
      case "SHA-512":
        normalizedSignatureAlg = CertSignatureAlgorithm.RSA_SHA512;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported RSA hash algorithm in CSR: ${hashName}. Supported: SHA-256, SHA-384, SHA-512`
        });
    }
  } else if (signatureAlgorithm === "ECDSA") {
    switch (hashName) {
      case "SHA-256":
        normalizedSignatureAlg = CertSignatureAlgorithm.ECDSA_SHA256;
        break;
      case "SHA-384":
        normalizedSignatureAlg = CertSignatureAlgorithm.ECDSA_SHA384;
        break;
      case "SHA-512":
        normalizedSignatureAlg = CertSignatureAlgorithm.ECDSA_SHA512;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported ECDSA hash algorithm in CSR: ${hashName}. Supported: SHA-256, SHA-384, SHA-512`
        });
    }
  } else if (signatureAlgorithm.startsWith("ML-DSA")) {
    switch (signatureAlgorithm) {
      case "ML-DSA-44":
        normalizedSignatureAlg = CertSignatureAlgorithm.ML_DSA_44;
        break;
      case "ML-DSA-65":
        normalizedSignatureAlg = CertSignatureAlgorithm.ML_DSA_65;
        break;
      case "ML-DSA-87":
        normalizedSignatureAlg = CertSignatureAlgorithm.ML_DSA_87;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported ML-DSA variant in CSR: ${signatureAlgorithm}. Supported: ML-DSA-44, ML-DSA-65, ML-DSA-87`
        });
    }
  } else if (signatureAlgorithm.startsWith("SLH-DSA")) {
    switch (signatureAlgorithm) {
      case "SLH-DSA-SHA2-128f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_128F;
        break;
      case "SLH-DSA-SHA2-128s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_128S;
        break;
      case "SLH-DSA-SHA2-192f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_192F;
        break;
      case "SLH-DSA-SHA2-192s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_192S;
        break;
      case "SLH-DSA-SHA2-256f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_256F;
        break;
      case "SLH-DSA-SHA2-256s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_256S;
        break;
      case "SLH-DSA-SHAKE-128f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_128F;
        break;
      case "SLH-DSA-SHAKE-128s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_128S;
        break;
      case "SLH-DSA-SHAKE-192f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_192F;
        break;
      case "SLH-DSA-SHAKE-192s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_192S;
        break;
      case "SLH-DSA-SHAKE-256f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_256F;
        break;
      case "SLH-DSA-SHAKE-256s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_256S;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported SLH-DSA variant in CSR: ${signatureAlgorithm}. Supported: SLH-DSA-SHA2-128f/s, SLH-DSA-SHA2-192f/s, SLH-DSA-SHA2-256f/s, SLH-DSA-SHAKE-128f/s, SLH-DSA-SHAKE-192f/s, SLH-DSA-SHAKE-256f/s`
        });
    }
  } else if (isCompositeAlgorithm(signatureAlgorithm)) {
    normalizedSignatureAlg = COMPOSITE_COMBINATIONS[signatureAlgorithm].signatureAlgorithm;
  } else {
    throw new BadRequestError({
      message: `Unsupported signature algorithm in CSR: ${signatureAlgorithm}. Supported: RSASSA-PKCS1-v1_5, ECDSA, ML-DSA, SLH-DSA, composite ML-DSA`
    });
  }

  return {
    keyAlgorithm,
    signatureAlgorithm: normalizedSignatureAlg
  };
};
