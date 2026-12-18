export enum CertSubjectAlternativeNameType {
  DNS_NAME = "dns_name",
  IP_ADDRESS = "ip_address",
  EMAIL = "email",
  URI = "uri",
  UPN = "upn"
}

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
  KDC_AUTH = "kdc_auth",
  TIME_STAMPING = "time_stamping",
  ANY_PURPOSE = "any_purpose"
}

export enum CertAttributeRule {
  ALLOW = "allow",
  DENY = "deny",
  REQUIRE = "require"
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
  HOURS = "hours",
  DAYS = "days",
  MONTHS = "months",
  YEARS = "years"
}

export enum CertSubjectAttributeType {
  COMMON_NAME = "common_name",
  ORGANIZATION = "organization",
  ORGANIZATIONAL_UNIT = "organizational_unit",
  COUNTRY = "country",
  STATE = "state",
  LOCALITY = "locality",
  DOMAIN_COMPONENT = "domain_component"
}

export const formatSANType = (type: CertSubjectAlternativeNameType): string => {
  switch (type) {
    case CertSubjectAlternativeNameType.DNS_NAME:
      return "DNS Name";
    case CertSubjectAlternativeNameType.IP_ADDRESS:
      return "IP Address";
    case CertSubjectAlternativeNameType.EMAIL:
      return "Email";
    case CertSubjectAlternativeNameType.URI:
      return "URI";
    case CertSubjectAlternativeNameType.UPN:
      return "UPN";
    default:
      return type;
  }
};

export const formatKeyUsage = (usage: CertKeyUsageType): string => {
  switch (usage) {
    case CertKeyUsageType.DIGITAL_SIGNATURE:
      return "Digital Signature";
    case CertKeyUsageType.KEY_ENCIPHERMENT:
      return "Key Encipherment";
    case CertKeyUsageType.NON_REPUDIATION:
      return "Non Repudiation";
    case CertKeyUsageType.DATA_ENCIPHERMENT:
      return "Data Encipherment";
    case CertKeyUsageType.KEY_AGREEMENT:
      return "Key Agreement";
    case CertKeyUsageType.KEY_CERT_SIGN:
      return "Key Cert Sign";
    case CertKeyUsageType.CRL_SIGN:
      return "CRL Sign";
    case CertKeyUsageType.ENCIPHER_ONLY:
      return "Encipher Only";
    case CertKeyUsageType.DECIPHER_ONLY:
      return "Decipher Only";
    default:
      return usage;
  }
};

export const EXTENDED_KEY_USAGE_LABELS: Record<CertExtendedKeyUsageType, string> = {
  [CertExtendedKeyUsageType.CLIENT_AUTH]: "Client Auth",
  [CertExtendedKeyUsageType.SERVER_AUTH]: "Server Auth",
  [CertExtendedKeyUsageType.CODE_SIGNING]: "Code Signing",
  [CertExtendedKeyUsageType.EMAIL_PROTECTION]: "Email Protection",
  [CertExtendedKeyUsageType.OCSP_SIGNING]: "OCSP Signing",
  [CertExtendedKeyUsageType.SMART_CARD_LOGON]: "Smart Card Logon",
  [CertExtendedKeyUsageType.KDC_AUTH]: "KDC Authentication",
  [CertExtendedKeyUsageType.TIME_STAMPING]: "Time Stamping",
  [CertExtendedKeyUsageType.ANY_PURPOSE]: "Any Extended Key Usage"
};

export const formatExtendedKeyUsage = (usage: CertExtendedKeyUsageType): string =>
  EXTENDED_KEY_USAGE_LABELS[usage] ?? usage;

export const formatSubjectAttributeType = (type: CertSubjectAttributeType): string => {
  switch (type) {
    case CertSubjectAttributeType.COMMON_NAME:
      return "Common Name (CN)";
    case CertSubjectAttributeType.ORGANIZATION:
      return "Organization (O)";
    case CertSubjectAttributeType.ORGANIZATIONAL_UNIT:
      return "Organizational Unit (OU)";
    case CertSubjectAttributeType.COUNTRY:
      return "Country (C)";
    case CertSubjectAttributeType.STATE:
      return "State/Province (ST)";
    case CertSubjectAttributeType.LOCALITY:
      return "Locality (L)";
    case CertSubjectAttributeType.DOMAIN_COMPONENT:
      return "Domain Component (DC)";
    default:
      return type;
  }
};

export const formatAttributeRule = (rule: CertAttributeRule): string => {
  switch (rule) {
    case CertAttributeRule.ALLOW:
      return "Allow";
    case CertAttributeRule.DENY:
      return "Deny";
    case CertAttributeRule.REQUIRE:
      return "Require";
    default:
      return rule;
  }
};

export const formatSanEffect = (effect: CertSanEffect): string => {
  switch (effect) {
    case CertSanEffect.ALLOW:
      return "Allow";
    case CertSanEffect.DENY:
      return "Deny";
    case CertSanEffect.REQUIRE:
      return "Require";
    default:
      return effect;
  }
};

export const SAN_TYPE_OPTIONS = Object.values(CertSubjectAlternativeNameType);
export const KEY_USAGE_OPTIONS = Object.values(CertKeyUsageType);
export const EXTENDED_KEY_USAGE_OPTIONS = Object.values(CertExtendedKeyUsageType);
export const DURATION_UNIT_OPTIONS = Object.values(CertDurationUnit);
export const SUBJECT_ATTRIBUTE_TYPE_OPTIONS = Object.values(CertSubjectAttributeType);
export const ATTRIBUTE_RULE_OPTIONS = Object.values(CertAttributeRule);
export const SAN_EFFECT_OPTIONS = Object.values(CertSanEffect);
export const POLICY_STATE_OPTIONS = Object.values(CertPolicyState);

export enum CertSubjectAttributeInclude {
  REQUIRED = "required",
  OPTIONAL = "optional",
  PROHIBIT = "prohibit"
}

export enum CertSanInclude {
  MANDATORY = "mandatory",
  OPTIONAL = "optional",
  PROHIBIT = "prohibit"
}

export const SUBJECT_ATTRIBUTE_INCLUDE_OPTIONS = Object.values(CertSubjectAttributeInclude);
export const SAN_INCLUDE_OPTIONS = Object.values(CertSanInclude);

export enum CertRequestReference {
  COMMON_NAME = "{{request.commonName}}"
}

export type TCertRequestReferenceValues = {
  commonName?: string;
};

export const COMMON_NAME_REFERENCE_LABEL = "Same as common name";

export const COMMON_NAME_REFERENCE_DESCRIPTION = "The common name of each request";

export const isRequestReference = (value: string): value is CertRequestReference =>
  (Object.values(CertRequestReference) as string[]).includes(value);

export const withIndefiniteArticle = (label: string): string =>
  `${/^[AEIO]/i.test(label) ? "an" : "a"} ${label}`;

export const formatRequestReferenceValue = (value: string): string =>
  value === CertRequestReference.COMMON_NAME ? COMMON_NAME_REFERENCE_LABEL : value;

export const USAGE_STATES = {
  REQUIRED: "required",
  OPTIONAL: "optional"
} as const;

export type UsageState = (typeof USAGE_STATES)[keyof typeof USAGE_STATES] | undefined;

export enum CertKeyAlgorithm {
  RSA_2048 = "RSA_2048",
  RSA_3072 = "RSA_3072",
  RSA_4096 = "RSA_4096",
  ECDSA_P256 = "EC_prime256v1",
  ECDSA_P384 = "EC_secp384r1",
  ML_DSA_44 = "ML-DSA-44",
  ML_DSA_65 = "ML-DSA-65",
  ML_DSA_87 = "ML-DSA-87"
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
  ML_DSA_87 = "ML-DSA-87"
}

export const SIGNATURE_ALGORITHM_OPTIONS = Object.values(CertSignatureAlgorithm);
export const KEY_ALGORITHM_OPTIONS = Object.values(CertKeyAlgorithm);

export const getSignatureAlgorithmDisplayName = (algorithm: CertSignatureAlgorithm): string => {
  switch (algorithm) {
    case CertSignatureAlgorithm.RSA_SHA256:
      return "RSA with SHA-256";
    case CertSignatureAlgorithm.RSA_SHA384:
      return "RSA with SHA-384";
    case CertSignatureAlgorithm.RSA_SHA512:
      return "RSA with SHA-512";
    case CertSignatureAlgorithm.ECDSA_SHA256:
      return "ECDSA with SHA-256";
    case CertSignatureAlgorithm.ECDSA_SHA384:
      return "ECDSA with SHA-384";
    case CertSignatureAlgorithm.ECDSA_SHA512:
      return "ECDSA with SHA-512";
    case CertSignatureAlgorithm.ML_DSA_44:
      return "ML-DSA-44";
    case CertSignatureAlgorithm.ML_DSA_65:
      return "ML-DSA-65";
    case CertSignatureAlgorithm.ML_DSA_87:
      return "ML-DSA-87";
    default:
      return algorithm;
  }
};

export const getKeyAlgorithmDisplayName = (algorithm: CertKeyAlgorithm): string => {
  switch (algorithm) {
    case CertKeyAlgorithm.RSA_2048:
      return "RSA 2048";
    case CertKeyAlgorithm.RSA_3072:
      return "RSA 3072";
    case CertKeyAlgorithm.RSA_4096:
      return "RSA 4096";
    case CertKeyAlgorithm.ECDSA_P256:
      return "ECDSA P-256";
    case CertKeyAlgorithm.ECDSA_P384:
      return "ECDSA P-384";
    case CertKeyAlgorithm.ML_DSA_44:
      return "ML-DSA-44";
    case CertKeyAlgorithm.ML_DSA_65:
      return "ML-DSA-65";
    case CertKeyAlgorithm.ML_DSA_87:
      return "ML-DSA-87";
    default:
      return algorithm;
  }
};

export const mapPolicySignatureAlgorithmToApi = (policyFormat: string): string => {
  const mapping: Record<string, string> = {
    "SHA256-RSA": "RSA-SHA256",
    "SHA384-RSA": "RSA-SHA384",
    "SHA512-RSA": "RSA-SHA512",
    "SHA256-ECDSA": "ECDSA-SHA256",
    "SHA384-ECDSA": "ECDSA-SHA384",
    "SHA512-ECDSA": "ECDSA-SHA512",
    "ML-DSA-44": "ML-DSA-44",
    "ML-DSA-65": "ML-DSA-65",
    "ML-DSA-87": "ML-DSA-87"
  };
  return mapping[policyFormat] || policyFormat;
};

export const mapPolicyKeyAlgorithmToApi = (policyFormat: string): string => {
  const mapping: Record<string, string> = {
    "RSA-2048": "RSA_2048",
    "RSA-3072": "RSA_3072",
    "RSA-4096": "RSA_4096",
    "ECDSA-P256": "EC_prime256v1",
    "ECDSA-P384": "EC_secp384r1",
    "ECDSA-P521": "EC_secp521r1",
    "ML-DSA-44": "ML-DSA-44",
    "ML-DSA-65": "ML-DSA-65",
    "ML-DSA-87": "ML-DSA-87"
  };
  return mapping[policyFormat] || policyFormat;
};

export const POLICY_PRESET_IDS = {
  CUSTOM: "custom",
  TLS_SERVER: "tls-server",
  TLS_CLIENT: "tls-client",
  CODE_SIGNING: "code-signing",
  DEVICE: "device",
  USER: "user",
  EMAIL_PROTECTION: "email-protection",
  DUAL_PURPOSE_SERVER: "dual-purpose-server",
  INTERMEDIATE_CA: "intermediate-ca"
} as const;

export type PolicyPresetId = (typeof POLICY_PRESET_IDS)[keyof typeof POLICY_PRESET_IDS];

export const ALGORITHM_FAMILIES = {
  ECDSA: {
    signature: ["SHA256-ECDSA", "SHA384-ECDSA", "SHA512-ECDSA"] as const,
    key: ["ECDSA-P256", "ECDSA-P384", "ECDSA-P521"] as const
  },
  RSA: {
    signature: ["SHA256-RSA", "SHA384-RSA", "SHA512-RSA"] as const,
    key: ["RSA-2048", "RSA-3072", "RSA-4096"] as const
  },
  ML_DSA: {
    signature: ["ML-DSA-44", "ML-DSA-65", "ML-DSA-87"] as const,
    key: ["ML-DSA-44", "ML-DSA-65", "ML-DSA-87"] as const
  }
} as const;

export enum CertExtensionInclude {
  ALLOWED = "allowed",
  REQUIRED = "required",
  DENIED = "denied"
}

export const CUSTOM_EXTENSION_INCLUDE_LABELS: Record<CertExtensionInclude, string> = {
  [CertExtensionInclude.ALLOWED]: "Allowed",
  [CertExtensionInclude.REQUIRED]: "Required",
  [CertExtensionInclude.DENIED]: "Denied"
};

export enum CertExtensionCriticality {
  CRITICAL = "critical",
  NOT_CRITICAL = "not_critical"
}

const MAX_CUSTOM_EXTENSION_VALUE_BYTES = 2048;
export const OID_PATTERN_SOURCE = "[0-2](\\.(0|[1-9][0-9]{0,14})){1,20}";
const TLS_FEATURE_PATTERN = /^[0-9]{1,5}(,[0-9]{1,5})*$/;
const SID_PATTERN = /^S-1-[0-9]{1,10}(-[0-9]{1,10}){1,14}$/;
const TEMPLATE_INFORMATION_PATTERN = new RegExp(
  `^(${OID_PATTERN_SOURCE}):(0|[1-9][0-9]{0,4})(\\.(0|[1-9][0-9]{0,4}))?$`
);

export const MS_APPLICATION_POLICIES_OID = "1.3.6.1.4.1.311.21.10";

const APPLICATION_POLICIES_PATTERN = new RegExp(`^${OID_PATTERN_SOURCE}(,${OID_PATTERN_SOURCE})*$`);
const MAX_APPLICATION_POLICIES = 20;
const MAX_OID_LENGTH = 64;
const MAX_APPLICATION_POLICY_OID_NUMBER = 4294967295;

const validateApplicationPolicies = (value: string): string | null => {
  if (!APPLICATION_POLICIES_PATTERN.test(value)) {
    return "Value must be a comma-separated list of object identifiers with no spaces, for example 1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2";
  }

  const oids = value.split(",");
  if (oids.length > MAX_APPLICATION_POLICIES) {
    return `Application policies can list at most ${MAX_APPLICATION_POLICIES} object identifiers`;
  }

  const hasInvalidOid = oids.some((oid) => {
    const [first, second] = oid.split(".");
    return oid.length > MAX_OID_LENGTH || (first !== "2" && Number(second) > 39);
  });
  if (hasInvalidOid) {
    return `Each object identifier must be at most ${MAX_OID_LENGTH} characters, and its second number must be 39 or lower when it starts with 0 or 1`;
  }

  if (
    oids.some((oid) =>
      oid.split(".").some((part) => Number(part) > MAX_APPLICATION_POLICY_OID_NUMBER)
    )
  ) {
    return `Each number in an object identifier must be ${MAX_APPLICATION_POLICY_OID_NUMBER} or lower`;
  }

  const duplicate = oids.find((oid, index) => oids.indexOf(oid) !== index);
  return duplicate ? `Object identifier ${duplicate} is listed more than once` : null;
};

export const CUSTOM_EXTENSION_PRESETS: Record<
  string,
  {
    label: string;
    placeholder: string;
    critical: boolean;
    validate: (value: string) => string | null;
  }
> = {
  "1.3.6.1.5.5.7.1.24": {
    critical: false,
    label: "TLS feature (must-staple)",
    placeholder: "5",
    validate: (value) =>
      TLS_FEATURE_PATTERN.test(value)
        ? null
        : "Value must be a comma-separated list of TLS feature numbers, for example 5 for OCSP must-staple"
  },
  "1.3.6.1.4.1.311.25.2": {
    critical: false,
    label: "AD SID security extension",
    placeholder: "S-1-5-21-...",
    validate: (value) =>
      SID_PATTERN.test(value) &&
      value
        .split("-")
        .slice(1)
        .every((part) => !(part.length > 1 && part.startsWith("0"))) &&
      value
        .split("-")
        .slice(3)
        .every((part) => Number(part) <= 0xffffffff)
        ? null
        : "Value must be a security identifier as Active Directory shows it, with no leading zeros and each sub-authority at most 4294967295, for example S-1-5-21-1004336348-1177238915-682003330-1103"
  },
  "1.3.6.1.4.1.311.20.2": {
    critical: false,
    label: "Certificate template name",
    placeholder: "Machine",
    validate: (value) => {
      if (value.length > 64) return "Template name cannot exceed 64 characters";
      return Array.from(value).some((character) => (character.codePointAt(0) ?? 0) > 0xffff)
        ? "Template name cannot contain characters outside the basic multilingual plane"
        : null;
    }
  },
  "1.3.6.1.4.1.311.21.7": {
    critical: false,
    label: "Certificate template information",
    placeholder: "1.3.6.1.4.1.311.21.8.1.2:100.3",
    validate: (value) =>
      TEMPLATE_INFORMATION_PATTERN.test(value)
        ? null
        : "Value must be the template OID, a colon, then the version, for example 1.3.6.1.4.1.311.21.8.1.2:100.3"
  },
  [MS_APPLICATION_POLICIES_OID]: {
    critical: false,
    label: "Application policies",
    placeholder: "1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2",
    validate: validateApplicationPolicies
  }
};

const getCustomExtensionPreset = (oid: string) =>
  Object.prototype.hasOwnProperty.call(CUSTOM_EXTENSION_PRESETS, oid)
    ? CUSTOM_EXTENSION_PRESETS[oid]
    : undefined;

export const getPresetExtensionCriticality = (oid: string): CertExtensionCriticality | null => {
  const preset = getCustomExtensionPreset(oid);
  if (!preset) return null;
  return preset.critical
    ? CertExtensionCriticality.CRITICAL
    : CertExtensionCriticality.NOT_CRITICAL;
};

export const isPresetExtensionOid = (oid: string) => Boolean(getCustomExtensionPreset(oid));

// Mirrored by ISSUER_GENERATED_CERT_EXTENSION_OID_LABELS in the backend's certificate-constants.ts,
// which does the real filtering. Add an OID to one and the two disagree.
export const ISSUER_GENERATED_EXTENSION_LABELS: Record<string, string> = {
  "1.3.6.1.4.1.11129.2.4.2": "Signed certificate timestamps",
  "1.3.6.1.4.1.11129.2.4.3": "Precertificate poison",
  "1.3.6.1.4.1.11129.2.4.5": "OCSP signed certificate timestamps",
  "1.3.101.75": "Certificate transparency information",
  "1.3.6.1.4.1.311.21.1": "CA version",
  "1.3.6.1.4.1.311.21.2": "Previous CA certificate hash"
};

export const isIssuerGeneratedExtensionOid = (oid: string) =>
  Object.prototype.hasOwnProperty.call(ISSUER_GENERATED_EXTENSION_LABELS, oid);

export const customExtensionLabelFor = (oid: string, label?: string | null) =>
  label?.trim() ||
  getCustomExtensionPreset(oid)?.label ||
  ISSUER_GENERATED_EXTENSION_LABELS[oid] ||
  oid;

export const validateCustomExtensionValue = (oid: string, value: string): string | null => {
  const preset = getCustomExtensionPreset(oid);
  if (preset) return preset.validate(value);
  return new TextEncoder().encode(value).length > MAX_CUSTOM_EXTENSION_VALUE_BYTES
    ? `Value cannot exceed ${MAX_CUSTOM_EXTENSION_VALUE_BYTES} bytes`
    : null;
};

export const validateCustomExtensionDefault = ({
  oid,
  value
}: {
  oid: string;
  value?: string | null;
}): string | null => {
  const trimmedOid = oid.trim();
  const trimmedValue = value?.trim();
  return trimmedOid && trimmedValue ? validateCustomExtensionValue(trimmedOid, trimmedValue) : null;
};

export const getCustomExtensionValuePlaceholder = (oid: string) =>
  getCustomExtensionPreset(oid)?.placeholder ?? "Value";

// An Application policies rule checks each OID in the list on its own, so each rule entry is one OID.
export const getCustomExtensionRulePlaceholder = (oid: string) =>
  oid === MS_APPLICATION_POLICIES_OID
    ? "1.3.6.1.5.5.7.3.1"
    : getCustomExtensionValuePlaceholder(oid);

export type TCustomExtensionRow = {
  oid: string;
  label?: string;
  critical?: CertExtensionCriticality | "";
  include: CertExtensionInclude;
  value: string;
};

export const groupCustomExtensionRows = (rows?: TCustomExtensionRow[] | null) => {
  const byOid = new Map<
    string,
    {
      oid: string;
      label?: string;
      critical?: CertExtensionCriticality;
      allowed: string[];
      required: string[];
      denied: string[];
    }
  >();

  (rows ?? [])
    .filter((row) => row.oid.trim())
    .forEach((row) => {
      const oid = row.oid.trim();
      const existing = byOid.get(oid) ?? { oid, allowed: [], required: [], denied: [] };
      const label = row.label?.trim();
      if (label) existing.label = label;
      if (row.critical) existing.critical = row.critical;
      existing[row.include].push(row.value.trim() || "*");
      byOid.set(oid, existing);
    });

  return [...byOid.values()].map(({ allowed, required, denied, ...rest }) => ({
    ...rest,
    ...(allowed.length && { allowed }),
    ...(required.length && { required }),
    ...(denied.length && { denied })
  }));
};
