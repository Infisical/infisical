import {
  certKeyAlgorithms,
  COMPOSITE_KEY_ALGORITHMS,
  isCompositeAlgorithm,
  isPqcAlgorithm
} from "@app/hooks/api/certificates/constants";
import { CertKeyAlgorithm } from "@app/hooks/api/certificates/enums";
import { CertKeySource } from "@app/hooks/api/signers";

import { PkiDocsUrls } from "../../../pki-docs-urls";

export const KEY_SOURCE_SUPPORTED_CA_KEY_ALGORITHMS: Partial<
  Record<CertKeySource, readonly CertKeyAlgorithm[]>
> = {
  [CertKeySource.Hsm]: [
    CertKeyAlgorithm.RSA_2048,
    CertKeyAlgorithm.RSA_4096,
    CertKeyAlgorithm.ECDSA_P256,
    CertKeyAlgorithm.ECDSA_P384,
    CertKeyAlgorithm.ML_DSA_44,
    CertKeyAlgorithm.ML_DSA_65,
    CertKeyAlgorithm.ML_DSA_87,
    CertKeyAlgorithm.MLDSA44_ECDSA_P256_SHA256,
    CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
    CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512
  ],
  [CertKeySource.AwsKms]: [
    CertKeyAlgorithm.RSA_2048,
    CertKeyAlgorithm.RSA_3072,
    CertKeyAlgorithm.RSA_4096,
    CertKeyAlgorithm.ECDSA_P256,
    CertKeyAlgorithm.ECDSA_P384,
    CertKeyAlgorithm.ECDSA_P521,
    CertKeyAlgorithm.ML_DSA_44,
    CertKeyAlgorithm.ML_DSA_65,
    CertKeyAlgorithm.ML_DSA_87,
    ...COMPOSITE_KEY_ALGORITHMS
  ]
};

export const isKeyAlgorithmSupportedByKeySource = (
  keySource: CertKeySource,
  keyAlgorithm: CertKeyAlgorithm
) => KEY_SOURCE_SUPPORTED_CA_KEY_ALGORITHMS[keySource]?.includes(keyAlgorithm) ?? true;

export enum CaKeyType {
  Classical = "classical",
  PostQuantum = "post-quantum",
  Composite = "composite"
}

export const CA_KEY_TYPE_LABELS: Record<CaKeyType, string> = {
  [CaKeyType.Classical]: "Classical",
  [CaKeyType.PostQuantum]: "Post-quantum",
  [CaKeyType.Composite]: "Composite"
};

export const CA_KEY_TYPE_DESCRIPTIONS: Record<CaKeyType, string> = {
  [CaKeyType.Classical]: "RSA or ECDSA keys. Every client supports them.",
  [CaKeyType.PostQuantum]: "ML-DSA keys. Clients need ML-DSA support.",
  [CaKeyType.Composite]:
    "ML-DSA paired with a classical key. A signature only counts if both verify. Few clients support composite yet, so check yours before using it."
};

export const FIPS_UNAVAILABLE_CA_KEY_ALGORITHMS: readonly CertKeyAlgorithm[] = [
  CertKeyAlgorithm.MLDSA44_ED25519_SHA512,
  CertKeyAlgorithm.MLDSA65_ED25519_SHA512
];

export const getCaKeyType = (keyAlgorithm: CertKeyAlgorithm): CaKeyType => {
  if (isCompositeAlgorithm(keyAlgorithm)) return CaKeyType.Composite;
  if (isPqcAlgorithm(keyAlgorithm)) return CaKeyType.PostQuantum;
  return CaKeyType.Classical;
};

export const getCaKeyAlgorithmOptions = (keySource: CertKeySource, keyType: CaKeyType) =>
  certKeyAlgorithms.filter(
    ({ value }) =>
      getCaKeyType(value) === keyType && isKeyAlgorithmSupportedByKeySource(keySource, value)
  );

export type HsmConnectorOption = { id: string; name: string; slotLabel: string };

export type WizardStep = {
  name: string;
  shortDescription: string;
  title: string;
  subtitle: string;
  rightLabel: string;
  rightDescription: string;
  docsUrl: string;
};

export const STEPS: WizardStep[] = [
  {
    name: "Basics",
    shortDescription: "Name and type",
    title: "Basics",
    subtitle: "Name the certificate authority and choose whether it is a root or intermediate.",
    rightLabel: "BASICS",
    rightDescription:
      "The name identifies the CA inside Infisical. A Root CA is self-signed and active immediately. An Intermediate CA is created pending a certificate, then signed by a parent CA after you generate its CSR. Delete Protection blocks deleting the CA until you turn it off.",
    docsUrl: PkiDocsUrls.ca.internal
  },
  {
    name: "Subject",
    shortDescription: "Distinguished name",
    title: "Subject",
    subtitle: "The distinguished name (DN) embedded in the CA certificate.",
    rightLabel: "SUBJECT",
    rightDescription:
      "The Common Name, Organization, and related fields make up the Distinguished Name that identifies this CA on every certificate it issues. At least one field is required.",
    docsUrl: PkiDocsUrls.ca.internal
  },
  {
    name: "Key & Validity",
    shortDescription: "Source, algorithm, validity",
    title: "Key & Validity",
    subtitle: "Choose where the signing key is generated and how long the CA is valid.",
    rightLabel: "KEY & VALIDITY",
    rightDescription:
      "Pick the key source: Infisical generates and manages the keypair, HSM keeps it inside your own Hardware Security Module, and AWS KMS creates it in your AWS account. With HSM and AWS KMS, every signature is performed there. The key type picks classical, post-quantum (ML-DSA) or composite keys. A composite key pairs ML-DSA with a classical key, and its signatures only count if both halves verify. HSM offers only the ECDSA combinations, and the Ed25519 combinations aren't available in FIPS mode. Root CAs are self-signed immediately, so their validity and path length are set here.",
    docsUrl: PkiDocsUrls.ca.internal
  },
  {
    name: "Distribution",
    shortDescription: "Revocation endpoints",
    title: "Distribution",
    subtitle: "Configure how clients check whether certificates from this CA are revoked.",
    rightLabel: "DISTRIBUTION",
    rightDescription:
      "Certificates issued by this CA carry revocation endpoints so clients can check their status. OCSP answers for one certificate at a time, while a CRL lists every certificate this CA has revoked. The Infisical-managed CRL endpoint is included by default; add backup URLs or disable the managed one as needed. CRL validity is how long each CRL is valid, 7 days by default.",
    docsUrl: PkiDocsUrls.ca.internal
  }
];
