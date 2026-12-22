import { TPkiCertificatePolicies, TPkiCertificatePoliciesInsert } from "@app/db/schemas/pki-certificate-policies";
import {
  CertExtendedKeyUsageType,
  CertKeyUsageType,
  CertPolicyState,
  CertSubjectAlternativeNameType,
  CertSubjectAttributeType
} from "@app/services/certificate-common/certificate-constants";
import type { TAltNameEntry } from "@app/services/certificate-common/certificate-constants";
import {
  TCustomExtensionRule,
  TProfileCustomExtension,
  TRequestCustomExtension,
  TResolvedCustomExtension
} from "@app/services/certificate-common/certificate-extension-fns";

export type TBasicConstraintsIsCAPolicy = CertPolicyState;

export interface TBasicConstraints {
  isCA?: TBasicConstraintsIsCAPolicy;
  maxPathLength?: number; // -1 = unlimited, 0+ = specific limit, undefined = not constrained
}

export type TSingleValuedSubjectAttributeType = Exclude<
  CertSubjectAttributeType,
  CertSubjectAttributeType.DOMAIN_COMPONENT
>;

/**
 * A domain component rule's values are comma-joined ordered sequences ("corp,example,com"), one per
 * entry, matched position by position. Every other attribute type takes plain patterns.
 */
export interface TSubjectRule {
  type: CertSubjectAttributeType;
  allowed?: string[];
  required?: string[];
  denied?: string[];
}

export interface TTemplateV2Policy {
  subject?: TSubjectRule[];
  sans?: Array<{
    type: CertSubjectAlternativeNameType;
    allowed?: string[];
    required?: string[];
    denied?: string[];
  }>;
  keyUsages?: {
    allowed?: CertKeyUsageType[];
    required?: CertKeyUsageType[];
    denied?: CertKeyUsageType[];
  };
  extendedKeyUsages?: {
    allowed?: CertExtendedKeyUsageType[];
    required?: CertExtendedKeyUsageType[];
    denied?: CertExtendedKeyUsageType[];
  };
  algorithms?: {
    signature?: string[];
    keyAlgorithm?: string[];
  };
  validity?: {
    max?: string;
  };
  customExtensions?: TCustomExtensionRule[];
}

export type TCertificatePolicy = TPkiCertificatePolicies & {
  subject?: TTemplateV2Policy["subject"];
  sans?: TTemplateV2Policy["sans"];
  keyUsages?: TTemplateV2Policy["keyUsages"];
  extendedKeyUsages?: TTemplateV2Policy["extendedKeyUsages"];
  algorithms?: TTemplateV2Policy["algorithms"];
  validity?: TTemplateV2Policy["validity"];
  basicConstraints?: TBasicConstraints | null;
  customExtensions?: TCustomExtensionRule[];
};

export type TCertificatePolicyInsert = TPkiCertificatePoliciesInsert & {
  subject?: TTemplateV2Policy["subject"] | null;
  sans?: TTemplateV2Policy["sans"] | null;
  keyUsages?: TTemplateV2Policy["keyUsages"] | null;
  extendedKeyUsages?: TTemplateV2Policy["extendedKeyUsages"] | null;
  algorithms?: TTemplateV2Policy["algorithms"] | null;
  validity?: TTemplateV2Policy["validity"] | null;
  basicConstraints?: TBasicConstraints | null;
  customExtensions?: TCustomExtensionRule[] | null;
};

export type TCertificatePolicyUpdate = Partial<
  Pick<TCertificatePolicy, "name" | "description" | "allowWildcardCertificates">
> & {
  subject?: TTemplateV2Policy["subject"] | null;
  sans?: TTemplateV2Policy["sans"] | null;
  keyUsages?: TTemplateV2Policy["keyUsages"] | null;
  extendedKeyUsages?: TTemplateV2Policy["extendedKeyUsages"] | null;
  algorithms?: TTemplateV2Policy["algorithms"] | null;
  validity?: TTemplateV2Policy["validity"] | null;
  basicConstraints?: TBasicConstraints | null;
  customExtensions?: TCustomExtensionRule[] | null;
};

export interface TCertificateRequest {
  commonName?: string;
  domainComponents?: string[];
  organization?: string;
  organizationalUnit?: string;
  locality?: string;
  state?: string;
  country?: string;
  email?: string;
  streetAddress?: string;
  postalCode?: string;
  keyUsages?: CertKeyUsageType[];
  extendedKeyUsages?: CertExtendedKeyUsageType[];
  subjectAlternativeNames?: Array<{
    type: CertSubjectAlternativeNameType;
    value: string;
  }>;
  validity?: {
    ttl: string;
  };
  notBefore?: Date;
  notAfter?: Date;
  signatureAlgorithm?: string;
  keyAlgorithm?: string;
  basicConstraints?: {
    isCA: boolean;
    pathLength?: number;
  };
  customExtensions?: TRequestCustomExtension[];
}

/**
 * Every subject value and SAN a CSR or certificate encodes. A CA given the CSR as it is signs these
 * rather than the request's single values and inferred SAN types, so the policy checks them too.
 */
export interface TEncodedRequestNames {
  subjectAttributes: Array<{ type: TSingleValuedSubjectAttributeType; value: string }>;
  /** Each SAN under its encoded type and, when different, the type inferred from its value. */
  subjectAlternativeNames: TAltNameEntry[];
}

export interface TPolicyValidationOptions {
  skipRequired?: boolean;
  issuerAddedExtensions?: TResolvedCustomExtension[];
  profileCustomExtensions?: TProfileCustomExtension[] | null;
  encodedNames?: TEncodedRequestNames;
  /**
   * The subject is already signed (an imported certificate), so its values are checked only as they
   * are, not also in the form a CA would sign them in.
   */
  isSubjectSigned?: boolean;
}

export interface TPolicyValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  resolvedCustomExtensions?: TResolvedCustomExtension[];
  ttlExceedsMax?: boolean;
}
