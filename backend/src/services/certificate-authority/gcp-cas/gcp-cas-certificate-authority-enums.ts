import { CertExtendedKeyUsageType, CertKeyUsageType } from "@app/services/certificate-common/certificate-constants";
import { CrlReason } from "@app/services/certificate/certificate-types";

export enum GcpCasPoolTier {
  ENTERPRISE = "enterprise",
  DEVOPS = "devops"
}

export const GCP_CAS_POOL_TIER_FROM_API: Record<string, GcpCasPoolTier> = {
  ENTERPRISE: GcpCasPoolTier.ENTERPRISE,
  DEVOPS: GcpCasPoolTier.DEVOPS
};

export enum GcpCasRevocationReason {
  UNSPECIFIED = "REVOCATION_REASON_UNSPECIFIED",
  KEY_COMPROMISE = "KEY_COMPROMISE",
  CERTIFICATE_AUTHORITY_COMPROMISE = "CERTIFICATE_AUTHORITY_COMPROMISE",
  AFFILIATION_CHANGED = "AFFILIATION_CHANGED",
  SUPERSEDED = "SUPERSEDED",
  CESSATION_OF_OPERATION = "CESSATION_OF_OPERATION",
  CERTIFICATE_HOLD = "CERTIFICATE_HOLD",
  PRIVILEGE_WITHDRAWN = "PRIVILEGE_WITHDRAWN",
  ATTRIBUTE_AUTHORITY_COMPROMISE = "ATTRIBUTE_AUTHORITY_COMPROMISE"
}

export const CRL_REASON_TO_GCP_CAS_REVOCATION_REASON: Record<CrlReason, GcpCasRevocationReason> = {
  [CrlReason.UNSPECIFIED]: GcpCasRevocationReason.UNSPECIFIED,
  [CrlReason.KEY_COMPROMISE]: GcpCasRevocationReason.KEY_COMPROMISE,
  [CrlReason.CA_COMPROMISE]: GcpCasRevocationReason.CERTIFICATE_AUTHORITY_COMPROMISE,
  [CrlReason.AFFILIATION_CHANGED]: GcpCasRevocationReason.AFFILIATION_CHANGED,
  [CrlReason.SUPERSEDED]: GcpCasRevocationReason.SUPERSEDED,
  [CrlReason.CESSATION_OF_OPERATION]: GcpCasRevocationReason.CESSATION_OF_OPERATION,
  [CrlReason.CERTIFICATE_HOLD]: GcpCasRevocationReason.CERTIFICATE_HOLD,
  [CrlReason.PRIVILEGE_WITHDRAWN]: GcpCasRevocationReason.PRIVILEGE_WITHDRAWN,
  [CrlReason.A_A_COMPROMISE]: GcpCasRevocationReason.ATTRIBUTE_AUTHORITY_COMPROMISE
};

export type TGcpCasKeyUsageOption =
  | "digitalSignature"
  | "contentCommitment"
  | "keyEncipherment"
  | "dataEncipherment"
  | "keyAgreement"
  | "certSign"
  | "crlSign"
  | "encipherOnly"
  | "decipherOnly";

export const GCP_CAS_KEY_USAGE_OPTION: Record<CertKeyUsageType, TGcpCasKeyUsageOption> = {
  [CertKeyUsageType.DIGITAL_SIGNATURE]: "digitalSignature",
  [CertKeyUsageType.NON_REPUDIATION]: "contentCommitment",
  [CertKeyUsageType.KEY_ENCIPHERMENT]: "keyEncipherment",
  [CertKeyUsageType.DATA_ENCIPHERMENT]: "dataEncipherment",
  [CertKeyUsageType.KEY_AGREEMENT]: "keyAgreement",
  [CertKeyUsageType.KEY_CERT_SIGN]: "certSign",
  [CertKeyUsageType.CRL_SIGN]: "crlSign",
  [CertKeyUsageType.ENCIPHER_ONLY]: "encipherOnly",
  [CertKeyUsageType.DECIPHER_ONLY]: "decipherOnly"
};

export type TGcpCasExtendedKeyUsageOption =
  | "serverAuth"
  | "clientAuth"
  | "codeSigning"
  | "emailProtection"
  | "timeStamping"
  | "ocspSigning";

// Google's ExtendedKeyUsageOptions has no field for the others, so they go in unknownExtendedKeyUsages by OID.
export const GCP_CAS_EXTENDED_KEY_USAGE_OPTION: Partial<
  Record<CertExtendedKeyUsageType, TGcpCasExtendedKeyUsageOption>
> = {
  [CertExtendedKeyUsageType.SERVER_AUTH]: "serverAuth",
  [CertExtendedKeyUsageType.CLIENT_AUTH]: "clientAuth",
  [CertExtendedKeyUsageType.CODE_SIGNING]: "codeSigning",
  [CertExtendedKeyUsageType.EMAIL_PROTECTION]: "emailProtection",
  [CertExtendedKeyUsageType.TIME_STAMPING]: "timeStamping",
  [CertExtendedKeyUsageType.OCSP_SIGNING]: "ocspSigning"
};

export const GCP_CAS_REQUEST_ID_NAMESPACE = "1fdd4333-3e91-4a9b-a9e6-0a75fe0ac2de";

export const GCP_CAS_REQUEST_TIMEOUT_MS = 30_000;

export const GCP_CAS_READ_BACK_WAIT_LIMIT_MS = 15 * 60_000;
