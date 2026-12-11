import { EXTERNAL_CA_TYPE_NAME_MAP } from "../ca/constants";
import { CaType } from "../ca/enums";
import { EnrollmentType } from "../certificateProfiles/types";
import { CertExtendedKeyUsage, CertKeyAlgorithm, CertKeyUsage, CrlReason } from "./enums";
import type { TCertificateExternalMetadata } from "./types";

export const enrollmentTypeToNameMap: Record<`${EnrollmentType}`, string> = {
  [EnrollmentType.API]: "API",
  [EnrollmentType.EST]: "EST",
  [EnrollmentType.ACME]: "ACME",
  [EnrollmentType.SCEP]: "SCEP",
  [EnrollmentType.MICROSOFT_AUTOENROLLMENT]: "Microsoft Autoenrollment"
};

export const getEnrollmentTypeName = (enrollmentType: string) =>
  Object.entries(enrollmentTypeToNameMap).find(([type]) => type === enrollmentType)?.[1] ??
  enrollmentType.toUpperCase();

export const certKeyAlgorithmToNameMap: { [K in CertKeyAlgorithm]: string } = {
  [CertKeyAlgorithm.RSA_2048]: "RSA 2048",
  [CertKeyAlgorithm.RSA_3072]: "RSA 3072",
  [CertKeyAlgorithm.RSA_4096]: "RSA 4096",
  [CertKeyAlgorithm.ECDSA_P256]: "ECDSA P256",
  [CertKeyAlgorithm.ECDSA_P384]: "ECDSA P384",
  [CertKeyAlgorithm.ECDSA_P521]: "ECDSA P521",
  [CertKeyAlgorithm.ML_DSA_44]: "ML-DSA-44",
  [CertKeyAlgorithm.ML_DSA_65]: "ML-DSA-65",
  [CertKeyAlgorithm.ML_DSA_87]: "ML-DSA-87"
};

export const certSignatureAlgorithmToNameMap: Record<string, string> = {
  "RSA-SHA256": "RSA with SHA-256",
  "RSA-SHA384": "RSA with SHA-384",
  "RSA-SHA512": "RSA with SHA-512",
  "ECDSA-SHA256": "ECDSA with SHA-256",
  "ECDSA-SHA384": "ECDSA with SHA-384",
  "ECDSA-SHA512": "ECDSA with SHA-512",
  "ML-DSA-44": "ML-DSA-44",
  "ML-DSA-65": "ML-DSA-65",
  "ML-DSA-87": "ML-DSA-87"
};

// Kept out of CertKeyAlgorithm so issuance pickers never offer SLH-DSA; discovery can still find it.
export const SLH_DSA_KEY_ALGORITHMS = [
  "SLH-DSA-SHA2-128f",
  "SLH-DSA-SHA2-128s",
  "SLH-DSA-SHA2-192f",
  "SLH-DSA-SHA2-192s",
  "SLH-DSA-SHA2-256f",
  "SLH-DSA-SHA2-256s",
  "SLH-DSA-SHAKE-128f",
  "SLH-DSA-SHAKE-128s",
  "SLH-DSA-SHAKE-192f",
  "SLH-DSA-SHAKE-192s",
  "SLH-DSA-SHAKE-256f",
  "SLH-DSA-SHAKE-256s"
] as const;

export const PQC_KEY_ALGORITHMS = [
  CertKeyAlgorithm.ML_DSA_44,
  CertKeyAlgorithm.ML_DSA_65,
  CertKeyAlgorithm.ML_DSA_87,
  ...SLH_DSA_KEY_ALGORITHMS
] as const;

export const isPqcAlgorithm = (label: string): boolean =>
  (PQC_KEY_ALGORITHMS as readonly string[]).includes(label);

export const certKeyAlgorithms = [
  { label: CertKeyAlgorithm.RSA_2048, value: CertKeyAlgorithm.RSA_2048 },
  { label: CertKeyAlgorithm.RSA_3072, value: CertKeyAlgorithm.RSA_3072 },
  { label: CertKeyAlgorithm.RSA_4096, value: CertKeyAlgorithm.RSA_4096 },
  { label: CertKeyAlgorithm.ECDSA_P256, value: CertKeyAlgorithm.ECDSA_P256 },
  { label: CertKeyAlgorithm.ECDSA_P384, value: CertKeyAlgorithm.ECDSA_P384 },
  { label: CertKeyAlgorithm.ECDSA_P521, value: CertKeyAlgorithm.ECDSA_P521 },
  { label: CertKeyAlgorithm.ML_DSA_44, value: CertKeyAlgorithm.ML_DSA_44 },
  { label: CertKeyAlgorithm.ML_DSA_65, value: CertKeyAlgorithm.ML_DSA_65 },
  { label: CertKeyAlgorithm.ML_DSA_87, value: CertKeyAlgorithm.ML_DSA_87 }
];

export const crlReasonToNameMap: { [K in CrlReason]: string } = {
  [CrlReason.UNSPECIFIED]: "Unspecified",
  [CrlReason.KEY_COMPROMISE]: "Key Compromise",
  [CrlReason.CA_COMPROMISE]: "CA Compromise",
  [CrlReason.AFFILIATION_CHANGED]: "Affiliation Changed",
  [CrlReason.SUPERSEDED]: "Superseded",
  [CrlReason.CESSATION_OF_OPERATION]: "Cessation of Operation",
  [CrlReason.CERTIFICATE_HOLD]: "Certificate Hold",
  // [CrlReason.REMOVE_FROM_CRL]: "Remove from CRL",
  [CrlReason.PRIVILEGE_WITHDRAWN]: "Privilege Withdrawn",
  [CrlReason.A_A_COMPROMISE]: "A/A Compromise"
};

// Certificates store the RFC 5280 reason code, not the name the revoke endpoint takes.
export const crlReasonCodeToNameMap: Record<number, string> = {
  0: crlReasonToNameMap[CrlReason.UNSPECIFIED],
  1: crlReasonToNameMap[CrlReason.KEY_COMPROMISE],
  2: crlReasonToNameMap[CrlReason.CA_COMPROMISE],
  3: crlReasonToNameMap[CrlReason.AFFILIATION_CHANGED],
  4: crlReasonToNameMap[CrlReason.SUPERSEDED],
  5: crlReasonToNameMap[CrlReason.CESSATION_OF_OPERATION],
  6: crlReasonToNameMap[CrlReason.CERTIFICATE_HOLD],
  9: crlReasonToNameMap[CrlReason.PRIVILEGE_WITHDRAWN],
  10: crlReasonToNameMap[CrlReason.A_A_COMPROMISE]
};

export const crlReasons = [
  { label: crlReasonToNameMap[CrlReason.UNSPECIFIED], value: CrlReason.UNSPECIFIED },
  { label: crlReasonToNameMap[CrlReason.KEY_COMPROMISE], value: CrlReason.KEY_COMPROMISE },
  { label: crlReasonToNameMap[CrlReason.CA_COMPROMISE], value: CrlReason.CA_COMPROMISE },
  {
    label: crlReasonToNameMap[CrlReason.AFFILIATION_CHANGED],
    value: CrlReason.AFFILIATION_CHANGED
  },
  { label: crlReasonToNameMap[CrlReason.SUPERSEDED], value: CrlReason.SUPERSEDED },
  {
    label: crlReasonToNameMap[CrlReason.CESSATION_OF_OPERATION],
    value: CrlReason.CESSATION_OF_OPERATION
  },
  { label: crlReasonToNameMap[CrlReason.CERTIFICATE_HOLD], value: CrlReason.CERTIFICATE_HOLD },
  {
    label: crlReasonToNameMap[CrlReason.PRIVILEGE_WITHDRAWN],
    value: CrlReason.PRIVILEGE_WITHDRAWN
  },
  { label: crlReasonToNameMap[CrlReason.A_A_COMPROMISE], value: CrlReason.A_A_COMPROMISE }
];

export const KEY_USAGES_OPTIONS = [
  { value: CertKeyUsage.DIGITAL_SIGNATURE, label: "Digital Signature" },
  { value: CertKeyUsage.KEY_ENCIPHERMENT, label: "Key Encipherment" },
  { value: CertKeyUsage.NON_REPUDIATION, label: "Non Repudiation" },
  { value: CertKeyUsage.DATA_ENCIPHERMENT, label: "Data Encipherment" },
  { value: CertKeyUsage.KEY_AGREEMENT, label: "Key Agreement" },
  { value: CertKeyUsage.KEY_CERT_SIGN, label: "Certificate Sign" },
  { value: CertKeyUsage.CRL_SIGN, label: "CRL Sign" },
  { value: CertKeyUsage.ENCIPHER_ONLY, label: "Encipher Only" },
  { value: CertKeyUsage.DECIPHER_ONLY, label: "Decipher Only" }
] as const;

export const EXTENDED_KEY_USAGE_LABELS: Record<CertExtendedKeyUsage, string> = {
  [CertExtendedKeyUsage.CLIENT_AUTH]: "Client Auth",
  [CertExtendedKeyUsage.SERVER_AUTH]: "Server Auth",
  [CertExtendedKeyUsage.EMAIL_PROTECTION]: "Email Protection",
  [CertExtendedKeyUsage.OCSP_SIGNING]: "OCSP Signing",
  [CertExtendedKeyUsage.SMART_CARD_LOGON]: "Smart Card Logon",
  [CertExtendedKeyUsage.CODE_SIGNING]: "Code Signing",
  [CertExtendedKeyUsage.TIMESTAMPING]: "Timestamping",
  [CertExtendedKeyUsage.ANY_PURPOSE]: "Any Extended Key Usage"
};

export const EXTENDED_KEY_USAGES_OPTIONS = Object.values(CertExtendedKeyUsage).map((value) => ({
  value,
  label: EXTENDED_KEY_USAGE_LABELS[value]
}));

export const buildExtendedKeyUsageToggleSchema = <T,>(field: T) =>
  Object.fromEntries(Object.values(CertExtendedKeyUsage).map((usage) => [usage, field])) as Record<
    CertExtendedKeyUsage,
    T
  >;

const getSignatureAlgorithmFamily = (signatureAlgorithm: string): string => {
  if (signatureAlgorithm.startsWith("ML-DSA")) return "ML-DSA";
  if (signatureAlgorithm.startsWith("SLH-DSA")) return "SLH-DSA";
  return signatureAlgorithm.split("-")[0];
};

const getCaKeyAlgorithmFamily = (caKeyAlgorithm: string): string | null => {
  if (caKeyAlgorithm.startsWith("RSA")) return "RSA";
  if (caKeyAlgorithm.startsWith("EC")) return "ECDSA";
  if (caKeyAlgorithm.startsWith("ML-DSA")) return "ML-DSA";
  if (caKeyAlgorithm.startsWith("SLH-DSA")) return "SLH-DSA";
  return null;
};

// Mirrors the CA signature check in the backend internal CA service. Keep both in sync.
export const getCaSignatureIncompatibilityReason = (
  signatureAlgorithm: string,
  caKeyAlgorithm?: string | null
): string | undefined => {
  if (!caKeyAlgorithm) return undefined;

  const caFamily = getCaKeyAlgorithmFamily(caKeyAlgorithm);
  if (!caFamily) return undefined;

  const caKeyName =
    (certKeyAlgorithmToNameMap as Record<string, string | undefined>)[caKeyAlgorithm] ??
    caKeyAlgorithm;

  if (caFamily === "ML-DSA" || caFamily === "SLH-DSA") {
    if (signatureAlgorithm === caKeyAlgorithm) return undefined;
    return `Incompatible with the profile's CA. Its ${caKeyName} key can only sign with ${caKeyName}.`;
  }

  if (getSignatureAlgorithmFamily(signatureAlgorithm) === caFamily) return undefined;

  return `Incompatible with the profile's CA. Its ${caKeyName} key can only sign ${caFamily} signature algorithms.`;
};

export const getCaSignatureIncompatibilityGroup = (caKeyAlgorithm?: string | null) => {
  if (!caKeyAlgorithm) return undefined;
  const caKeyName =
    (certKeyAlgorithmToNameMap as Record<string, string | undefined>)[caKeyAlgorithm] ??
    caKeyAlgorithm;
  return `Incompatible with ${caKeyName}`;
};

export const SIGNATURE_ALGORITHMS_OPTIONS = [
  { value: "RSA-SHA256", label: "RSA-SHA256" },
  { value: "RSA-SHA384", label: "RSA-SHA384" },
  { value: "RSA-SHA512", label: "RSA-SHA512" },
  { value: "ECDSA-SHA256", label: "ECDSA-SHA256" },
  { value: "ECDSA-SHA384", label: "ECDSA-SHA384" },
  { value: "ECDSA-SHA512", label: "ECDSA-SHA512" },
  { value: "ML-DSA-44", label: "ML-DSA-44" },
  { value: "ML-DSA-65", label: "ML-DSA-65" },
  { value: "ML-DSA-87", label: "ML-DSA-87" }
] as const;

export type TCertificateProviderReference = {
  provider: string;
  references: { label: string; value: string; copyLabel?: string }[];
};

type TExternalMetadataType = TCertificateExternalMetadata["type"];

type TProviderReferencesOf<T extends TExternalMetadataType> = (
  metadata: Extract<TCertificateExternalMetadata, { type: T }>
) => TCertificateProviderReference["references"];

const PROVIDER_REFERENCES: { [T in TExternalMetadataType]: TProviderReferencesOf<T> } = {
  [CaType.DIGICERT]: ({ orderId, certificateId }) => [
    { label: "Order ID", value: String(orderId) },
    ...(certificateId !== undefined
      ? [{ label: "DigiCert Certificate ID", value: String(certificateId) }]
      : [])
  ],
  [CaType.GODADDY]: ({ certificateId }) => [{ label: "Certificate ID", value: certificateId }],
  [CaType.AWS_ACM_PUBLIC_CA]: ({ arn }) => [{ label: "Certificate ARN", value: arn }],
  [CaType.GCP_CAS]: ({ certificateName }) => [
    {
      label: "Certificate Resource Name",
      value: certificateName,
      copyLabel: "Copy certificate resource name"
    }
  ]
};

export const getCertificateProviderReference = (
  metadata?: TCertificateExternalMetadata | null
): TCertificateProviderReference | null => {
  if (!metadata) return null;
  const referencesOf = PROVIDER_REFERENCES[metadata.type] as
    | TProviderReferencesOf<TExternalMetadataType>
    | undefined;
  if (!referencesOf) return null;
  return {
    provider: EXTERNAL_CA_TYPE_NAME_MAP[metadata.type],
    references: referencesOf(metadata)
  };
};
