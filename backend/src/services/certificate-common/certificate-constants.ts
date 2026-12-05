import RE2 from "re2";
import { z } from "zod";

import { ms } from "@app/lib/ms";

/**
 * Knex's `t.string(col)` maps to `varchar(255)`, which is what every PKI table uses for its
 * free-form text columns. Validate against the same bound at the API edge so an over-long value
 * fails as a 422 ValidationFailure instead of reaching Postgres and surfacing as a `22001`
 * (string_data_right_truncation) wrapped in a 500.
 */
export const PKI_TEXT_COLUMN_MAX_LENGTH = 255;

export const PKI_ALT_NAMES_COLUMN_MAX_LENGTH = 4096;

/**
 * Post-quantum keys and signatures (ML-DSA, SLH-DSA) make PEM CSRs far larger than RSA/ECDSA ones;
 * an SLH-DSA-256f CSR alone is over 60 KB.
 */
export const CSR_MAX_LENGTH = 128 * 1024;

export const csrSchema = z
  .string()
  .trim()
  .min(1, "CSR cannot be empty")
  .max(CSR_MAX_LENGTH, "CSR cannot exceed 128 KB");

const MAX_CERTIFICATE_TTL_MS = 100 * 365 * 24 * 60 * 60 * 1000;

/**
 * Free-form description of a PKI resource. Bounded to the `varchar(255)` description column shared
 * by pki_certificate_profiles, pki_certificate_policies, pki_syncs, and
 * pki_discovery_configs.
 */
export const pkiDescriptionSchema = z
  .string()
  .trim()
  .max(PKI_TEXT_COLUMN_MAX_LENGTH, `Description cannot exceed ${PKI_TEXT_COLUMN_MAX_LENGTH} characters`);

export const subjectAttributeSchema = z.string().trim().max(PKI_TEXT_COLUMN_MAX_LENGTH);

export const domainComponentSchema = z
  .string()
  .trim()
  .min(1, "Domain component cannot be empty")
  .max(255)
  .refine((value) => !value.includes(","), { message: "Domain component cannot contain a comma" });

export const MAX_DOMAIN_COMPONENTS = 50;

/**
 * Domain components are persisted comma-joined into a single `varchar(255)` column
 * (certificate_requests.domainComponents, certificates.subjectDomainComponents), so the combined
 * length is what has to fit — bounding each component individually is not enough.
 */
export const domainComponentsSchema = z
  .array(domainComponentSchema)
  .max(MAX_DOMAIN_COMPONENTS)
  .refine(
    (components) => components.join(",").length <= PKI_TEXT_COLUMN_MAX_LENGTH,
    `Domain components cannot exceed ${PKI_TEXT_COLUMN_MAX_LENGTH} characters in total`
  );

export enum CertificateRequestStatus {
  PENDING_APPROVAL = "pending_approval",
  PENDING = "pending",
  PENDING_VALIDATION = "pending_validation",
  ISSUED = "issued",
  FAILED = "failed",
  REJECTED = "rejected"
}

export enum CertificateIssuanceOperation {
  ISSUE = "issue",
  SIGN = "sign",
  ORDER = "order",
  RENEW = "renew"
}

// Where an issuance or renewal failed, which decides whether a failure notice may blame the CA.
export enum CaOperationFailureStage {
  // Infisical refused or failed before any CA call, for example a policy or eligibility check.
  Infisical = "infisical",
  Ca = "ca",
  // The CA issued the certificate and Infisical stored it, but linking it to its request failed.
  AttachingIssuedCertificate = "attaching-issued-certificate"
}

export enum CertSubjectAlternativeNameType {
  DNS_NAME = "dns_name",
  IP_ADDRESS = "ip_address",
  EMAIL = "email",
  URI = "uri",
  UPN = "upn"
}

export const ACME_SAN_TYPES: CertSubjectAlternativeNameType[] = [
  CertSubjectAlternativeNameType.DNS_NAME,
  CertSubjectAlternativeNameType.IP_ADDRESS
];

export enum TAltNameType {
  EMAIL = "email",
  DNS = "dns",
  IP = "ip",
  URL = "url",
  UPN = "upn"
}

export const CERT_SUBJECT_ALTERNATIVE_NAMES: Record<
  CertSubjectAlternativeNameType,
  { generalNameType: TAltNameType; otherNameOid?: string }
> = {
  [CertSubjectAlternativeNameType.DNS_NAME]: { generalNameType: TAltNameType.DNS },
  [CertSubjectAlternativeNameType.IP_ADDRESS]: { generalNameType: TAltNameType.IP },
  [CertSubjectAlternativeNameType.EMAIL]: { generalNameType: TAltNameType.EMAIL },
  [CertSubjectAlternativeNameType.URI]: { generalNameType: TAltNameType.URL },
  [CertSubjectAlternativeNameType.UPN]: {
    generalNameType: TAltNameType.UPN,
    otherNameOid: "1.3.6.1.4.1.311.20.2.3"
  }
};

export const SUPPORTED_GENERAL_NAME_TYPES: ReadonlySet<string> = new Set<string>(
  Object.values(CERT_SUBJECT_ALTERNATIVE_NAMES).map(({ generalNameType }) => generalNameType)
);

export const GENERAL_NAME_TYPES_WITH_OTHER_NAME: ReadonlySet<string> = new Set<string>(
  Object.values(CERT_SUBJECT_ALTERNATIVE_NAMES)
    .filter(({ otherNameOid }) => otherNameOid)
    .map(({ generalNameType }) => generalNameType)
);

export enum CertKeyUsageType {
  DIGITAL_SIGNATURE = "digital_signature",
  KEY_ENCIPHERMENT = "key_encipherment",
  NON_REPUDIATION = "non_repudiation",
  DATA_ENCIPHERMENT = "data_encipherment",
  KEY_AGREEMENT = "key_agreement",
  KEY_CERT_SIGN = "key_cert_sign",
  CRL_SIGN = "crl_sign",
  ENCIPHER_ONLY = "encipher_only",
  DECIPHER_ONLY = "decipher_only"
}

export enum CertExtendedKeyUsageType {
  CLIENT_AUTH = "client_auth",
  SERVER_AUTH = "server_auth",
  CODE_SIGNING = "code_signing",
  EMAIL_PROTECTION = "email_protection",
  OCSP_SIGNING = "ocsp_signing",
  SMART_CARD_LOGON = "smart_card_logon",
  TIME_STAMPING = "time_stamping",
  ANY_PURPOSE = "any_purpose"
}

export enum CertExtendedKeyUsage {
  CLIENT_AUTH = "clientAuth",
  SERVER_AUTH = "serverAuth",
  CODE_SIGNING = "codeSigning",
  EMAIL_PROTECTION = "emailProtection",
  TIMESTAMPING = "timeStamping",
  OCSP_SIGNING = "ocspSigning",
  SMART_CARD_LOGON = "smartCardLogon",
  ANY_PURPOSE = "anyExtendedKeyUsage"
}

export enum CertIncludeType {
  MANDATORY = "mandatory",
  OPTIONAL = "optional",
  PROHIBIT = "prohibit"
}

export enum CertAttributeRule {
  ALLOW = "allow",
  DENY = "deny"
}

export enum CertSanEffect {
  ALLOW = "allow",
  DENY = "deny",
  REQUIRE = "require"
}

export enum CertPolicyState {
  ALLOWED = "allowed",
  REQUIRED = "required",
  DENIED = "denied"
}

export enum CertDurationUnit {
  DAYS = "days",
  MONTHS = "months",
  YEARS = "years"
}

export enum CertSubjectAttributeType {
  COMMON_NAME = "common_name",
  ORGANIZATION = "organization",
  COUNTRY = "country",
  STATE = "state",
  LOCALITY = "locality",
  ORGANIZATIONAL_UNIT = "organizational_unit",
  DOMAIN_COMPONENT = "domain_component"
}

export const mapKeyUsageToLegacy = (usage: CertKeyUsageType): string => {
  switch (usage) {
    case CertKeyUsageType.DIGITAL_SIGNATURE:
      return "digitalSignature";
    case CertKeyUsageType.KEY_ENCIPHERMENT:
      return "keyEncipherment";
    case CertKeyUsageType.NON_REPUDIATION:
      return "nonRepudiation";
    case CertKeyUsageType.DATA_ENCIPHERMENT:
      return "dataEncipherment";
    case CertKeyUsageType.KEY_AGREEMENT:
      return "keyAgreement";
    case CertKeyUsageType.KEY_CERT_SIGN:
      return "keyCertSign";
    case CertKeyUsageType.CRL_SIGN:
      return "cRLSign";
    case CertKeyUsageType.ENCIPHER_ONLY:
      return "encipherOnly";
    case CertKeyUsageType.DECIPHER_ONLY:
      return "decipherOnly";
    default:
      return usage;
  }
};

const KEY_USAGE_BY_ALIAS = new Map<string, CertKeyUsageType>(
  Object.values(CertKeyUsageType).flatMap((standard) => [
    [mapKeyUsageToLegacy(standard), standard] as const,
    [standard, standard] as const
  ])
);

export const mapLegacyKeyUsageToStandard = (usage: string): CertKeyUsageType => {
  const standard = KEY_USAGE_BY_ALIAS.get(usage);
  if (!standard) {
    throw new Error(`Unknown key usage: ${usage}`);
  }
  return standard;
};

export const CERT_EXTENDED_KEY_USAGES: Record<
  CertExtendedKeyUsageType,
  { oid: string; legacyName: CertExtendedKeyUsage }
> = {
  [CertExtendedKeyUsageType.CLIENT_AUTH]: { oid: "1.3.6.1.5.5.7.3.2", legacyName: CertExtendedKeyUsage.CLIENT_AUTH },
  [CertExtendedKeyUsageType.SERVER_AUTH]: { oid: "1.3.6.1.5.5.7.3.1", legacyName: CertExtendedKeyUsage.SERVER_AUTH },
  [CertExtendedKeyUsageType.CODE_SIGNING]: { oid: "1.3.6.1.5.5.7.3.3", legacyName: CertExtendedKeyUsage.CODE_SIGNING },
  [CertExtendedKeyUsageType.EMAIL_PROTECTION]: {
    oid: "1.3.6.1.5.5.7.3.4",
    legacyName: CertExtendedKeyUsage.EMAIL_PROTECTION
  },
  [CertExtendedKeyUsageType.OCSP_SIGNING]: { oid: "1.3.6.1.5.5.7.3.9", legacyName: CertExtendedKeyUsage.OCSP_SIGNING },
  [CertExtendedKeyUsageType.SMART_CARD_LOGON]: {
    oid: "1.3.6.1.4.1.311.20.2.2",
    legacyName: CertExtendedKeyUsage.SMART_CARD_LOGON
  },
  [CertExtendedKeyUsageType.TIME_STAMPING]: { oid: "1.3.6.1.5.5.7.3.8", legacyName: CertExtendedKeyUsage.TIMESTAMPING },
  [CertExtendedKeyUsageType.ANY_PURPOSE]: { oid: "2.5.29.37.0", legacyName: CertExtendedKeyUsage.ANY_PURPOSE }
};

const EXTENDED_KEY_USAGE_BY_ALIAS = new Map<string, CertExtendedKeyUsageType>(
  Object.entries(CERT_EXTENDED_KEY_USAGES).flatMap(([standard, { legacyName }]) => [
    // accepted in both the legacy camelCase form and the current snake_case form
    [legacyName, standard as CertExtendedKeyUsageType],
    [standard, standard as CertExtendedKeyUsageType]
  ])
);

export const mapExtendedKeyUsageToLegacy = (usage: CertExtendedKeyUsageType): string =>
  CERT_EXTENDED_KEY_USAGES[usage]?.legacyName ?? usage;

export const mapLegacyExtendedKeyUsageToStandard = (usage: string): CertExtendedKeyUsageType => {
  const standard = EXTENDED_KEY_USAGE_BY_ALIAS.get(usage);
  if (!standard) {
    throw new Error(`Unknown extended key usage: ${usage}`);
  }
  return standard;
};

export enum CertKeyAlgorithm {
  RSA_2048 = "RSA_2048",
  RSA_3072 = "RSA_3072",
  RSA_4096 = "RSA_4096",
  ECDSA_P256 = "EC_prime256v1",
  ECDSA_P384 = "EC_secp384r1",
  ECDSA_P521 = "EC_secp521r1",
  ML_DSA_44 = "ML-DSA-44",
  ML_DSA_65 = "ML-DSA-65",
  ML_DSA_87 = "ML-DSA-87",
  SLH_DSA_SHA2_128F = "SLH-DSA-SHA2-128f",
  SLH_DSA_SHA2_128S = "SLH-DSA-SHA2-128s",
  SLH_DSA_SHA2_192F = "SLH-DSA-SHA2-192f",
  SLH_DSA_SHA2_192S = "SLH-DSA-SHA2-192s",
  SLH_DSA_SHA2_256F = "SLH-DSA-SHA2-256f",
  SLH_DSA_SHA2_256S = "SLH-DSA-SHA2-256s",
  SLH_DSA_SHAKE_128F = "SLH-DSA-SHAKE-128f",
  SLH_DSA_SHAKE_128S = "SLH-DSA-SHAKE-128s",
  SLH_DSA_SHAKE_192F = "SLH-DSA-SHAKE-192f",
  SLH_DSA_SHAKE_192S = "SLH-DSA-SHAKE-192s",
  SLH_DSA_SHAKE_256F = "SLH-DSA-SHAKE-256f",
  SLH_DSA_SHAKE_256S = "SLH-DSA-SHAKE-256s",
  MLDSA87_ECDSA_P384_SHA512 = "MLDSA87-ECDSA-P384-SHA512",
  MLDSA65_ECDSA_P256_SHA512 = "MLDSA65-ECDSA-P256-SHA512",
  MLDSA44_ECDSA_P256_SHA256 = "MLDSA44-ECDSA-P256-SHA256",
  MLDSA65_RSA3072_PSS_SHA512 = "MLDSA65-RSA3072-PSS-SHA512",
  MLDSA65_ED25519_SHA512 = "MLDSA65-Ed25519-SHA512",
  MLDSA44_ED25519_SHA512 = "MLDSA44-Ed25519-SHA512"
}

export enum CertSignatureAlgorithm {
  RSA_SHA256 = "RSA-SHA256",
  RSA_SHA384 = "RSA-SHA384",
  RSA_SHA512 = "RSA-SHA512",
  ECDSA_SHA256 = "ECDSA-SHA256",
  ECDSA_SHA384 = "ECDSA-SHA384",
  ECDSA_SHA512 = "ECDSA-SHA512",
  ML_DSA_44 = "ML-DSA-44",
  ML_DSA_65 = "ML-DSA-65",
  ML_DSA_87 = "ML-DSA-87",
  SLH_DSA_SHA2_128F = "SLH-DSA-SHA2-128f",
  SLH_DSA_SHA2_128S = "SLH-DSA-SHA2-128s",
  SLH_DSA_SHA2_192F = "SLH-DSA-SHA2-192f",
  SLH_DSA_SHA2_192S = "SLH-DSA-SHA2-192s",
  SLH_DSA_SHA2_256F = "SLH-DSA-SHA2-256f",
  SLH_DSA_SHA2_256S = "SLH-DSA-SHA2-256s",
  SLH_DSA_SHAKE_128F = "SLH-DSA-SHAKE-128f",
  SLH_DSA_SHAKE_128S = "SLH-DSA-SHAKE-128s",
  SLH_DSA_SHAKE_192F = "SLH-DSA-SHAKE-192f",
  SLH_DSA_SHAKE_192S = "SLH-DSA-SHAKE-192s",
  SLH_DSA_SHAKE_256F = "SLH-DSA-SHAKE-256f",
  SLH_DSA_SHAKE_256S = "SLH-DSA-SHAKE-256s",
  MLDSA87_ECDSA_P384_SHA512 = "MLDSA87-ECDSA-P384-SHA512",
  MLDSA65_ECDSA_P256_SHA512 = "MLDSA65-ECDSA-P256-SHA512",
  MLDSA44_ECDSA_P256_SHA256 = "MLDSA44-ECDSA-P256-SHA256",
  MLDSA65_RSA3072_PSS_SHA512 = "MLDSA65-RSA3072-PSS-SHA512",
  MLDSA65_ED25519_SHA512 = "MLDSA65-Ed25519-SHA512",
  MLDSA44_ED25519_SHA512 = "MLDSA44-Ed25519-SHA512"
}

export enum CertificateRenewalErrorType {
  TEMPLATE_VALIDATION_FAILED = "TEMPLATE_VALIDATION_FAILED",
  CA_NOT_FOUND = "CA_NOT_FOUND",
  CA_INACTIVE = "CA_INACTIVE",
  CERTIFICATE_OUTLIVES_CA = "CERTIFICATE_OUTLIVES_CA",
  TTL_TOO_SHORT = "TTL_TOO_SHORT",
  NOT_ELIGIBLE = "NOT_ELIGIBLE",
  VALIDITY_EXCEEDS_MAXIMUM = "VALIDITY_EXCEEDS_MAXIMUM",
  NOT_ALLOWED_BY_TEMPLATE = "NOT_ALLOWED_BY_TEMPLATE",
  UNKNOWN_ERROR = "UNKNOWN_ERROR"
}

export const CERTIFICATE_RENEWAL_CONFIG = {
  MIN_RENEW_BEFORE_DAYS: 1,
  MAX_RENEW_BEFORE_DAYS: 30,
  QUEUE_BATCH_SIZE: 100,
  DAILY_CRON_SCHEDULE: "0 0 * * *",
  QUEUE_START_DELAY_MS: 5000
} as const;

export const DEFAULT_CRL_VALIDITY_DAYS = 7;
export const MIN_CRL_VALIDITY_DAYS = 1;
export const MAX_CRL_VALIDITY_DAYS = 365;
export const CRL_REBUILD_MAX_LEAD_HOURS = 24;
export const CRL_REBUILD_LEAD_HOURS_PER_VALIDITY_DAY = 12;
export const CRL_VALIDITY_TOLERANCE_HOURS = 1;
export const CRL_REVOCATION_CATCH_UP_MARGIN_MINUTES = 5;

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

// Policies store RSA and ECDSA algorithms in their own spelling; every other request value is stored as is.
const POLICY_ALGORITHM_ALIASES = {
  ECDSA: {
    signature: {
      "SHA256-ECDSA": CertSignatureAlgorithm.ECDSA_SHA256,
      "SHA384-ECDSA": CertSignatureAlgorithm.ECDSA_SHA384,
      "SHA512-ECDSA": CertSignatureAlgorithm.ECDSA_SHA512
    },
    key: {
      "ECDSA-P256": CertKeyAlgorithm.ECDSA_P256,
      "ECDSA-P384": CertKeyAlgorithm.ECDSA_P384,
      "ECDSA-P521": CertKeyAlgorithm.ECDSA_P521
    }
  },
  RSA: {
    signature: {
      "SHA256-RSA": CertSignatureAlgorithm.RSA_SHA256,
      "SHA384-RSA": CertSignatureAlgorithm.RSA_SHA384,
      "SHA512-RSA": CertSignatureAlgorithm.RSA_SHA512
    },
    key: {
      "RSA-2048": CertKeyAlgorithm.RSA_2048,
      "RSA-3072": CertKeyAlgorithm.RSA_3072,
      "RSA-4096": CertKeyAlgorithm.RSA_4096
    }
  }
} as const;

export const ALGORITHM_FAMILIES = {
  ECDSA: {
    signature: Object.keys(POLICY_ALGORITHM_ALIASES.ECDSA.signature),
    key: Object.keys(POLICY_ALGORITHM_ALIASES.ECDSA.key)
  },
  RSA: {
    signature: Object.keys(POLICY_ALGORITHM_ALIASES.RSA.signature),
    key: Object.keys(POLICY_ALGORITHM_ALIASES.RSA.key)
  }
};

export const POLICY_SIGNATURE_ALGORITHM_TO_REQUEST: Record<string, string> = {
  ...POLICY_ALGORITHM_ALIASES.ECDSA.signature,
  ...POLICY_ALGORITHM_ALIASES.RSA.signature
};

export const POLICY_KEY_ALGORITHM_TO_REQUEST: Record<string, string> = {
  ...POLICY_ALGORITHM_ALIASES.ECDSA.key,
  ...POLICY_ALGORITHM_ALIASES.RSA.key
};

export const SAN_TYPE_OPTIONS = Object.values(CertSubjectAlternativeNameType);
export const KEY_USAGE_OPTIONS = Object.values(CertKeyUsageType);
export const EXTENDED_KEY_USAGE_OPTIONS = Object.values(CertExtendedKeyUsageType);
export const INCLUDE_TYPE_OPTIONS = Object.values(CertIncludeType);
export const DURATION_UNIT_OPTIONS = Object.values(CertDurationUnit);
export const SUBJECT_ATTRIBUTE_TYPE_OPTIONS = Object.values(CertSubjectAttributeType);
export const ATTRIBUTE_RULE_OPTIONS = Object.values(CertAttributeRule);
export const SAN_EFFECT_OPTIONS = Object.values(CertSanEffect);
export const POLICY_STATE_OPTIONS = Object.values(CertPolicyState);
export const KEY_ALGORITHM_OPTIONS = Object.values(CertKeyAlgorithm);
export const SIGNATURE_ALGORITHM_OPTIONS = Object.values(CertSignatureAlgorithm);

export const POLICY_SIGNATURE_ALGORITHM_VALUES = [
  ...Object.keys(POLICY_SIGNATURE_ALGORITHM_TO_REQUEST),
  ...SIGNATURE_ALGORITHM_OPTIONS
];
export const POLICY_KEY_ALGORITHM_VALUES = [...Object.keys(POLICY_KEY_ALGORITHM_TO_REQUEST), ...KEY_ALGORITHM_OPTIONS];

// A policy accepts both spellings of the RSA and ECDSA algorithms, but errors and docs list one per algorithm: the
// policy spelling the UI stores, then the algorithms that have no alias.
const withoutAliasedValues = (aliases: Record<string, string>, values: string[]) => {
  const aliased = new Set(Object.values(aliases));
  return [...Object.keys(aliases), ...values.filter((value) => !aliased.has(value))];
};

export const POLICY_SIGNATURE_ALGORITHM_DOCUMENTED_VALUES = withoutAliasedValues(
  POLICY_SIGNATURE_ALGORITHM_TO_REQUEST,
  SIGNATURE_ALGORITHM_OPTIONS
);
export const POLICY_KEY_ALGORITHM_DOCUMENTED_VALUES = withoutAliasedValues(
  POLICY_KEY_ALGORITHM_TO_REQUEST,
  KEY_ALGORITHM_OPTIONS
);

export enum CertExtensionCriticality {
  CRITICAL = "critical",
  NOT_CRITICAL = "not_critical"
}

export const CUSTOM_EXTENSION_PRESET_OIDS = {
  TLS_FEATURE: "1.3.6.1.5.5.7.1.24",
  NTDS_SID: "1.3.6.1.4.1.311.25.2",
  MS_CERTIFICATE_TEMPLATE_NAME: "1.3.6.1.4.1.311.20.2",
  MS_CERTIFICATE_TEMPLATE_INFORMATION: "1.3.6.1.4.1.311.21.7"
} as const;

export const MICROSOFT_AUTOENROLLMENT_EXTENSION_OIDS = [
  CUSTOM_EXTENSION_PRESET_OIDS.NTDS_SID,
  CUSTOM_EXTENSION_PRESET_OIDS.MS_CERTIFICATE_TEMPLATE_INFORMATION
];

export const MAX_CUSTOM_EXTENSIONS_PER_PROFILE = 10;

/**
 * AWS Private CA accepts at most 3 entries in ApiPassthrough.Extensions.CustomExtensions and rejects the
 * request with an unexplained ValidationException past that, so the limit is enforced before we call them.
 */
export const MAX_CUSTOM_EXTENSIONS_PER_AWS_PCA_PROFILE = 3;
export const MAX_CUSTOM_EXTENSION_RULES_PER_POLICY = 20;
export const CUSTOM_EXTENSIONS_WITH_CSR_ERROR_MESSAGE =
  "Custom extensions cannot be supplied alongside a certificate signing request. Include them in the request itself, or let Infisical generate the key.";
export const MAX_CUSTOM_EXTENSION_VALUE_BYTES = 2048;

/**
 * AWS Private CA caps ObjectIdentifier at 64 characters and it is the strictest CA we integrate with,
 * so bounding here turns a too-long OID into a 422 from us rather than an opaque error from them.
 */
export const MAX_CERT_EXTENSION_OID_LENGTH = 64;

export const RESERVED_CERT_EXTENSION_OID_PREFIXES = ["2.5.29."] as const;

export const RESERVED_CERT_EXTENSION_OID_MESSAGES: Record<string, string> = {
  "1.3.6.1.5.5.7.1.1":
    "OID 1.3.6.1.5.5.7.1.1 is the authority information access extension, which Infisical manages, so it cannot be used as a custom extension.",
  "1.3.6.1.4.1.311.20.2.3":
    "Use a UPN subject alternative name instead of declaring OID 1.3.6.1.4.1.311.20.2.3 as a custom extension."
};

// Mirrored by ISSUER_GENERATED_EXTENSION_LABELS in the frontend's shared certificate-constants.ts,
// which filters the renewal form. Add an OID to one and the two disagree.
export const ISSUER_GENERATED_CERT_EXTENSION_OID_LABELS: Record<string, string> = {
  "1.3.6.1.4.1.11129.2.4.2": "signed certificate timestamp list",
  "1.3.6.1.4.1.11129.2.4.3": "precertificate poison",
  "1.3.6.1.4.1.11129.2.4.5": "OCSP signed certificate timestamp list",
  "1.3.101.75": "certificate transparency information",
  "1.3.6.1.4.1.311.21.1": "certification authority version",
  "1.3.6.1.4.1.311.21.2": "previous certification authority certificate hash"
};

export const CERT_EXTENSION_OID_PATTERN_SOURCE = "[0-2](\\.(0|[1-9][0-9]{0,14})){1,20}";

const CERT_EXTENSION_OID_PATTERN = new RE2(`^${CERT_EXTENSION_OID_PATTERN_SOURCE}$`);

export const certificateExtensionOidSchema = z
  .string()
  .trim()
  .max(MAX_CERT_EXTENSION_OID_LENGTH, `OID cannot exceed ${MAX_CERT_EXTENSION_OID_LENGTH} characters`)
  .superRefine((oid, ctx) => {
    if (!CERT_EXTENSION_OID_PATTERN.test(oid)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "OID must be dot-separated integers, for example 1.3.6.1.4.1.311.25.2"
      });
      return;
    }

    const [first, second] = oid.split(".");
    if (first !== "2" && Number(second) > 39) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "When an OID starts with 0 or 1, its second arc must be 39 or lower"
      });
    }
  });

export const customExtensionLabelSchema = z
  .string()
  .trim()
  .min(1, "Name cannot be empty")
  .max(64, "Name cannot exceed 64 characters");

export const customExtensionValueSchema = z
  .string()
  .trim()
  .min(1, "Value cannot be empty")
  .max(PKI_ALT_NAMES_COLUMN_MAX_LENGTH, "Value is too large");

export const resolvedCustomExtensionSchema = z.object({
  oid: z.string().max(MAX_CERT_EXTENSION_OID_LENGTH),
  critical: z.boolean(),
  value: z.string().max(PKI_ALT_NAMES_COLUMN_MAX_LENGTH),
  displayValue: z.string().max(PKI_ALT_NAMES_COLUMN_MAX_LENGTH).optional()
});

export const subjectAlternativeNameSchema = z.object({
  type: z.nativeEnum(CertSubjectAlternativeNameType),
  value: z
    .string()
    .trim()
    .min(1, "SAN value cannot be empty")
    .max(PKI_TEXT_COLUMN_MAX_LENGTH, `SAN value cannot exceed ${PKI_TEXT_COLUMN_MAX_LENGTH} characters`)
});

// The item schema is a parameter so a route can add field descriptions without copying the list's limits.
export const buildAltNamesSchema = <T extends z.ZodType<{ value: string }>>(item: T) =>
  z
    .array(item)
    .max(100, "Cannot exceed 100 subject alternative names")
    .refine(
      (names) => names.map((san) => san.value).join(",").length <= PKI_ALT_NAMES_COLUMN_MAX_LENGTH,
      `Subject alternative names cannot exceed ${PKI_ALT_NAMES_COLUMN_MAX_LENGTH} characters in total`
    );

export const customExtensionRequestSchema = z.object({
  oid: certificateExtensionOidSchema,
  value: customExtensionValueSchema.optional(),
  critical: z.boolean().optional()
});

export const buildCustomExtensionsSchema = <T extends z.ZodType<{ oid: string }>>(item: T) =>
  z
    .array(item)
    .max(MAX_CUSTOM_EXTENSIONS_PER_PROFILE)
    .superRefine((extensions, ctx) => {
      const seen = new Set<string>();
      extensions.forEach((extension, index) => {
        if (seen.has(extension.oid)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index, "oid"],
            message: `Duplicate custom extension for OID '${extension.oid}'. Each OID must appear only once.`
          });
        }
        seen.add(extension.oid);
      });
    });

export const certificateAttributesSchema = z.object({
  commonName: subjectAttributeSchema.nullish(),
  organization: subjectAttributeSchema.nullish(),
  organizationalUnit: subjectAttributeSchema.nullish(),
  country: subjectAttributeSchema.nullish(),
  state: subjectAttributeSchema.nullish(),
  locality: subjectAttributeSchema.nullish(),
  domainComponents: domainComponentsSchema.nullish(),
  keyUsages: z.nativeEnum(CertKeyUsageType).array().max(20).optional(),
  extendedKeyUsages: z.nativeEnum(CertExtendedKeyUsageType).array().max(20).optional(),
  altNames: buildAltNamesSchema(subjectAlternativeNameSchema).optional(),
  signatureAlgorithm: z.nativeEnum(CertSignatureAlgorithm).optional(),
  keyAlgorithm: z.nativeEnum(CertKeyAlgorithm).optional(),
  ttl: z
    .string()
    .trim()
    .max(32)
    .refine((val) => {
      if (!val) return true;
      const parsed = ms(val);
      return parsed > 0 && parsed <= MAX_CERTIFICATE_TTL_MS;
    }, "TTL must be a positive duration that ends within 100 years")
    .optional(),
  basicConstraints: z
    .object({
      isCA: z.boolean(),
      pathLength: z.number().int().min(0).max(255).optional()
    })
    .optional(),
  customExtensions: buildCustomExtensionsSchema(customExtensionRequestSchema).optional()
});
