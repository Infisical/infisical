import * as x509 from "@peculiar/x509";
import RE2 from "re2";

import { crypto } from "@app/lib/crypto/cryptography";
import { isPqcAlgorithm } from "@app/lib/crypto/pqc";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

/**
 * Certificates we mint just-in-time are verified by gateways, relays, and agents on hosts whose
 * clocks we do not control. A notBefore of "now" makes a fresh certificate look not-yet-valid to a
 * host running behind us, and a notAfter of "issuance + ttl" makes a short-lived one look already
 * expired to a host running ahead of us, so widen the window by this tolerance at both ends.
 *
 * Lives here rather than next to the getNotBefore/getNotAfter helpers in certificate-authority-fns
 * so `@app/lib/ssh` can read it without importing that module and closing an import cycle.
 */
export const CERT_CLOCK_SKEW_MS = 2 * 60 * 1000;

/* eslint-disable no-bitwise */
export const createSerialNumber = () => {
  const randomBytes = crypto.randomBytes(20); // 20 bytes = 160 bits
  randomBytes[0] = randomBytes[0] & 0x7f || 0x01;
  return randomBytes.toString("hex");
};

// on anything short-lived these belong together: backdating the start without pushing out the
// expiry leaves the certificate rejected as expired by a host whose clock runs ahead of ours
export const getNotBeforeWithClockSkew = (issuedAt: Date) => new Date(issuedAt.getTime() - CERT_CLOCK_SKEW_MS);

export const getNotAfterWithClockSkew = (expiresAt: Date) => new Date(expiresAt.getTime() + CERT_CLOCK_SKEW_MS);

export const keyAlgorithmToAlgCfg = (keyAlgorithm: CertKeyAlgorithm) => {
  if (isPqcAlgorithm(keyAlgorithm)) {
    return { name: keyAlgorithm, hash: keyAlgorithm, namedCurve: keyAlgorithm };
  }
  switch (keyAlgorithm) {
    case CertKeyAlgorithm.RSA_3072:
      return {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256",
        publicExponent: new Uint8Array([1, 0, 1]),
        modulusLength: 3072
      };
    case CertKeyAlgorithm.RSA_4096:
      return {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256",
        publicExponent: new Uint8Array([1, 0, 1]),
        modulusLength: 4096
      };
    case CertKeyAlgorithm.ECDSA_P256:
      return {
        name: "ECDSA",
        namedCurve: "P-256",
        hash: "SHA-256"
      };
    case CertKeyAlgorithm.ECDSA_P384:
      return {
        name: "ECDSA",
        namedCurve: "P-384",
        hash: "SHA-384"
      };
    case CertKeyAlgorithm.ECDSA_P521:
      return {
        name: "ECDSA",
        namedCurve: "P-521",
        hash: "SHA-512"
      };
    default: {
      // RSA_2048
      return {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256",
        publicExponent: new Uint8Array([1, 0, 1]),
        modulusLength: 2048
      };
    }
  }
};

export const splitPemChain = (pemText: string) => {
  const re2Pattern = new RE2("-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----", "g");

  return re2Pattern.match(pemText) || [];
};

/** Null when any block in the chain is not a certificate. */
export const parsePemCertificateChain = (chainPem: string): x509.X509Certificate[] | null => {
  const chainBlocks = splitPemChain(chainPem);
  if (chainBlocks.length !== (chainPem.match(/-----BEGIN /g) ?? []).length) return null;

  try {
    return chainBlocks.map((pem) => new x509.X509Certificate(pem));
  } catch {
    return null;
  }
};

export const constructPemChainFromCerts = (certificates: x509.X509Certificate[]) =>
  certificates
    .map((cert) => cert.toString("pem"))
    .join("\n")
    .trim();
