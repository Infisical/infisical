import { CertKeyAlgorithm, CertSignatureAlgorithm } from "@app/services/certificate/certificate-types";

export enum CompositeClassicalAlgorithm {
  EcdsaP256 = "ECDSA-P256",
  EcdsaP384 = "ECDSA-P384",
  Rsa3072Pss = "RSA3072-PSS",
  Ed25519 = "Ed25519"
}

export type TCompositeAlgorithm =
  | CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512
  | CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512
  | CertKeyAlgorithm.MLDSA44_ECDSA_P256_SHA256
  | CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512
  | CertKeyAlgorithm.MLDSA65_ED25519_SHA512
  | CertKeyAlgorithm.MLDSA44_ED25519_SHA512;

type TCompositeMlDsa = {
  algorithm: CertKeyAlgorithm.ML_DSA_44 | CertKeyAlgorithm.ML_DSA_65 | CertKeyAlgorithm.ML_DSA_87;
  oid: string;
  publicKeyLength: number;
  signatureLength: number;
};

export type TCompositeCombination = {
  algorithm: TCompositeAlgorithm;
  signatureAlgorithm: CertSignatureAlgorithm;
  oid: string;
  label: string;
  preHash: "sha256" | "sha512";
  mlDsa: TCompositeMlDsa;
  classical: CompositeClassicalAlgorithm;
};

export const ML_DSA_44_OID = "2.16.840.1.101.3.4.3.17";
export const ML_DSA_65_OID = "2.16.840.1.101.3.4.3.18";
export const ML_DSA_87_OID = "2.16.840.1.101.3.4.3.19";

const ML_DSA_44: TCompositeMlDsa = {
  algorithm: CertKeyAlgorithm.ML_DSA_44,
  oid: ML_DSA_44_OID,
  publicKeyLength: 1312,
  signatureLength: 2420
};
const ML_DSA_65: TCompositeMlDsa = {
  algorithm: CertKeyAlgorithm.ML_DSA_65,
  oid: ML_DSA_65_OID,
  publicKeyLength: 1952,
  signatureLength: 3309
};
const ML_DSA_87: TCompositeMlDsa = {
  algorithm: CertKeyAlgorithm.ML_DSA_87,
  oid: ML_DSA_87_OID,
  publicKeyLength: 2592,
  signatureLength: 4627
};

export const ML_DSA_PROFILES = [ML_DSA_44, ML_DSA_65, ML_DSA_87];

const combination = (
  algorithm: TCompositeAlgorithm,
  signatureAlgorithm: CertSignatureAlgorithm,
  oidArc: number,
  mlDsa: TCompositeMlDsa,
  preHash: TCompositeCombination["preHash"],
  classical: CompositeClassicalAlgorithm
): TCompositeCombination => ({
  algorithm,
  signatureAlgorithm,
  oid: `1.3.6.1.5.5.7.6.${oidArc}`,
  label: `COMPSIG-${algorithm}`,
  preHash,
  mlDsa,
  classical
});

export const COMPOSITE_COMBINATIONS: Record<TCompositeAlgorithm, TCompositeCombination> = {
  [CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512]: combination(
    CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512,
    CertSignatureAlgorithm.MLDSA87_ECDSA_P384_SHA512,
    49,
    ML_DSA_87,
    "sha512",
    CompositeClassicalAlgorithm.EcdsaP384
  ),
  [CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512]: combination(
    CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
    CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512,
    45,
    ML_DSA_65,
    "sha512",
    CompositeClassicalAlgorithm.EcdsaP256
  ),
  [CertKeyAlgorithm.MLDSA44_ECDSA_P256_SHA256]: combination(
    CertKeyAlgorithm.MLDSA44_ECDSA_P256_SHA256,
    CertSignatureAlgorithm.MLDSA44_ECDSA_P256_SHA256,
    40,
    ML_DSA_44,
    "sha256",
    CompositeClassicalAlgorithm.EcdsaP256
  ),
  [CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512]: combination(
    CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512,
    CertSignatureAlgorithm.MLDSA65_RSA3072_PSS_SHA512,
    41,
    ML_DSA_65,
    "sha512",
    CompositeClassicalAlgorithm.Rsa3072Pss
  ),
  [CertKeyAlgorithm.MLDSA65_ED25519_SHA512]: combination(
    CertKeyAlgorithm.MLDSA65_ED25519_SHA512,
    CertSignatureAlgorithm.MLDSA65_ED25519_SHA512,
    48,
    ML_DSA_65,
    "sha512",
    CompositeClassicalAlgorithm.Ed25519
  ),
  [CertKeyAlgorithm.MLDSA44_ED25519_SHA512]: combination(
    CertKeyAlgorithm.MLDSA44_ED25519_SHA512,
    CertSignatureAlgorithm.MLDSA44_ED25519_SHA512,
    39,
    ML_DSA_44,
    "sha512",
    CompositeClassicalAlgorithm.Ed25519
  )
};

export const isCompositeAlgorithm = (algorithm: string | null | undefined): algorithm is TCompositeAlgorithm =>
  Boolean(algorithm) && Object.prototype.hasOwnProperty.call(COMPOSITE_COMBINATIONS, algorithm as string);
