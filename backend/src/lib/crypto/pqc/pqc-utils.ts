import { PrivateKeyInfo } from "@peculiar/asn1-pkcs8";
import { AsnConvert, OctetString } from "@peculiar/asn1-schema";
import { AlgorithmIdentifier, SubjectPublicKeyInfo } from "@peculiar/asn1-x509";

import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { COMPOSITE_COMBINATIONS, ML_DSA_44_OID, ML_DSA_65_OID, ML_DSA_87_OID } from "./composite/composite-algorithms";

// OIDs per RFC 9881
const SLH_DSA_SHA2_128S_OID = "2.16.840.1.101.3.4.3.20";
const SLH_DSA_SHA2_128F_OID = "2.16.840.1.101.3.4.3.21";
const SLH_DSA_SHA2_192S_OID = "2.16.840.1.101.3.4.3.22";
const SLH_DSA_SHA2_192F_OID = "2.16.840.1.101.3.4.3.23";
const SLH_DSA_SHA2_256S_OID = "2.16.840.1.101.3.4.3.24";
const SLH_DSA_SHA2_256F_OID = "2.16.840.1.101.3.4.3.25";
const SLH_DSA_SHAKE_128S_OID = "2.16.840.1.101.3.4.3.26";
const SLH_DSA_SHAKE_128F_OID = "2.16.840.1.101.3.4.3.27";
const SLH_DSA_SHAKE_192S_OID = "2.16.840.1.101.3.4.3.28";
const SLH_DSA_SHAKE_192F_OID = "2.16.840.1.101.3.4.3.29";
const SLH_DSA_SHAKE_256S_OID = "2.16.840.1.101.3.4.3.30";
const SLH_DSA_SHAKE_256F_OID = "2.16.840.1.101.3.4.3.31";

export const PQC_KEY_ALGORITHMS: string[] = [
  CertKeyAlgorithm.ML_DSA_44,
  CertKeyAlgorithm.ML_DSA_65,
  CertKeyAlgorithm.ML_DSA_87,
  CertKeyAlgorithm.SLH_DSA_SHA2_128F,
  CertKeyAlgorithm.SLH_DSA_SHA2_128S,
  CertKeyAlgorithm.SLH_DSA_SHA2_192F,
  CertKeyAlgorithm.SLH_DSA_SHA2_192S,
  CertKeyAlgorithm.SLH_DSA_SHA2_256F,
  CertKeyAlgorithm.SLH_DSA_SHA2_256S,
  CertKeyAlgorithm.SLH_DSA_SHAKE_128F,
  CertKeyAlgorithm.SLH_DSA_SHAKE_128S,
  CertKeyAlgorithm.SLH_DSA_SHAKE_192F,
  CertKeyAlgorithm.SLH_DSA_SHAKE_192S,
  CertKeyAlgorithm.SLH_DSA_SHAKE_256F,
  CertKeyAlgorithm.SLH_DSA_SHAKE_256S,
  ...Object.keys(COMPOSITE_COMBINATIONS)
];

const PQC_ALGORITHMS = new Set(PQC_KEY_ALGORITHMS);

export const isPqcAlgorithm = (keyAlgorithm: string): boolean => {
  return PQC_ALGORITHMS.has(keyAlgorithm);
};

const OID_TO_NAME: Record<string, string> = {
  [ML_DSA_44_OID]: CertKeyAlgorithm.ML_DSA_44,
  [ML_DSA_65_OID]: CertKeyAlgorithm.ML_DSA_65,
  [ML_DSA_87_OID]: CertKeyAlgorithm.ML_DSA_87,
  [SLH_DSA_SHA2_128S_OID]: CertKeyAlgorithm.SLH_DSA_SHA2_128S,
  [SLH_DSA_SHA2_128F_OID]: CertKeyAlgorithm.SLH_DSA_SHA2_128F,
  [SLH_DSA_SHA2_192S_OID]: CertKeyAlgorithm.SLH_DSA_SHA2_192S,
  [SLH_DSA_SHA2_192F_OID]: CertKeyAlgorithm.SLH_DSA_SHA2_192F,
  [SLH_DSA_SHA2_256S_OID]: CertKeyAlgorithm.SLH_DSA_SHA2_256S,
  [SLH_DSA_SHA2_256F_OID]: CertKeyAlgorithm.SLH_DSA_SHA2_256F,
  [SLH_DSA_SHAKE_128S_OID]: CertKeyAlgorithm.SLH_DSA_SHAKE_128S,
  [SLH_DSA_SHAKE_128F_OID]: CertKeyAlgorithm.SLH_DSA_SHAKE_128F,
  [SLH_DSA_SHAKE_192S_OID]: CertKeyAlgorithm.SLH_DSA_SHAKE_192S,
  [SLH_DSA_SHAKE_192F_OID]: CertKeyAlgorithm.SLH_DSA_SHAKE_192F,
  [SLH_DSA_SHAKE_256S_OID]: CertKeyAlgorithm.SLH_DSA_SHAKE_256S,
  [SLH_DSA_SHAKE_256F_OID]: CertKeyAlgorithm.SLH_DSA_SHAKE_256F,
  ...Object.fromEntries(Object.values(COMPOSITE_COMBINATIONS).map(({ oid, algorithm }) => [oid, algorithm]))
};

const NAME_TO_OID: Record<string, string> = Object.fromEntries(Object.entries(OID_TO_NAME).map(([k, v]) => [v, k]));

export const pqcOidToName = (oid: string): string | null => OID_TO_NAME[oid] || null;
export const pqcNameToOid = (name: string): string | null => NAME_TO_OID[name] || null;

export const encodePkcs8 = (oid: string, rawPrivateKey: Uint8Array) => {
  const pkcs8 = new PrivateKeyInfo({
    version: 0,
    privateKeyAlgorithm: new AlgorithmIdentifier({ algorithm: oid }),
    privateKey: new OctetString(rawPrivateKey)
  });
  return Buffer.from(AsnConvert.serialize(pkcs8));
};

export const encodeSpki = (oid: string, rawPublicKey: Uint8Array) => {
  const spki = new SubjectPublicKeyInfo({
    algorithm: new AlgorithmIdentifier({ algorithm: oid }),
    subjectPublicKey: new Uint8Array(rawPublicKey).buffer
  });
  return Buffer.from(AsnConvert.serialize(spki));
};

export const extractRawKeyFromSpki = (der: Buffer) => {
  const parsed = AsnConvert.parse(der, SubjectPublicKeyInfo);
  return Buffer.from(parsed.subjectPublicKey);
};

export const resolveSpkiPqcAlgorithm = (spkiDer: BufferSource): string | null => {
  try {
    return pqcOidToName(AsnConvert.parse(spkiDer, SubjectPublicKeyInfo).algorithm.algorithm);
  } catch {
    return null;
  }
};
