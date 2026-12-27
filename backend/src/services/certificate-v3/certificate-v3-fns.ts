import * as x509 from "@peculiar/x509";

import { extractAlgorithmsFromCSR } from "@app/lib/certificates/csr";
import { createDistinguishedName } from "@app/lib/certificates/distinguished-name";
import { BadRequestError } from "@app/lib/errors";
import { pick } from "@app/lib/fn";
import { toExactDurationString } from "@app/lib/ms";
import {
  CertExtendedKeyUsage,
  CertKeyUsage,
  CertSubjectAlternativeNameType,
  mapLegacyAltNameType,
  TAltNameType,
  toAltNameMappings
} from "@app/services/certificate/certificate-types";

import { AWS_ACM_CERTIFICATE_VALIDITY_DAYS } from "../certificate-authority/aws-acm-public-ca/aws-acm-public-ca-certificate-authority-enums";
import { CaType } from "../certificate-authority/certificate-authority-enums";
import { validateGcpCasIssuanceInputs } from "../certificate-authority/gcp-cas/gcp-cas-certificate-authority-fns";
import { validateGoDaddyIssuanceInputs } from "../certificate-authority/godaddy/godaddy-certificate-authority-validators";
import {
  ZEROSSL_VALIDITY_DAYS_200,
  ZEROSSL_VALIDITY_DAYS_90
} from "../certificate-authority/zerossl/zerossl-certificate-authority-enums";
import { validateZeroSslIssuanceInputs } from "../certificate-authority/zerossl/zerossl-certificate-authority-validators";
import {
  ACME_SAN_TYPES,
  CertExtendedKeyUsageType,
  CertKeyUsageType,
  mapLegacyExtendedKeyUsageToStandard,
  mapLegacyKeyUsageToStandard
} from "../certificate-common/certificate-constants";
import {
  buildSubjectOverrideForCsr,
  extractCertificateRequestFromCSR
} from "../certificate-common/certificate-csr-utils";
import {
  includesSan,
  isRequestReference,
  isValidSanValue,
  parsePolicyTtl,
  RequestReference
} from "../certificate-policy/certificate-policy-fns";
import { TCertificateRequest } from "../certificate-policy/certificate-policy-types";
import { EnrollmentType, TCertificateProfileDefaults } from "../certificate-profile/certificate-profile-types";
import { TAltNameEntry, TIssuerNameOverride } from "./certificate-v3-types";

export const calculateRenewalThreshold = (
  profileRenewBeforeDays: number | undefined,
  certificateTtlInDays: number
): number | undefined => {
  if (profileRenewBeforeDays === undefined) {
    return undefined;
  }

  if (profileRenewBeforeDays >= certificateTtlInDays) {
    // If renewBeforeDays >= TTL, renew 1 day before expiry
    return Math.max(1, certificateTtlInDays - 1);
  }

  return profileRenewBeforeDays;
};

/**
 * Tells a caller whose request carried notBefore or notAfter how to retry on the profile's external CA, naming only
 * that CA's own limit.
 */
export const describeExternalCaValidityRetry = ({
  caType,
  profileDefaultTtlDays
}: {
  caType: CaType;
  profileDefaultTtlDays?: number;
}): string => {
  const useDefault = ", or leave ttl out to use the profile's default TTL";
  if (caType === CaType.AWS_ACM_PUBLIC_CA) {
    const days = AWS_ACM_CERTIFICATE_VALIDITY_DAYS;
    return `Remove them and pass ttl "${days}d"${profileDefaultTtlDays === days ? useDefault : ""}. AWS Certificate Manager issues every certificate for ${days} days.`;
  }
  if (caType === CaType.ZEROSSL) {
    const validDefaults =
      profileDefaultTtlDays === ZEROSSL_VALIDITY_DAYS_90 || profileDefaultTtlDays === ZEROSSL_VALIDITY_DAYS_200;
    return `Remove them and pass ttl "${ZEROSSL_VALIDITY_DAYS_90}d" or "${ZEROSSL_VALIDITY_DAYS_200}d"${validDefaults ? useDefault : ""}. ZeroSSL only supports exact ${ZEROSSL_VALIDITY_DAYS_90}d or ${ZEROSSL_VALIDITY_DAYS_200}d validity periods.`;
  }
  if (caType === CaType.ADCS) {
    return `Remove them. Microsoft ADCS takes the validity from its certificate template.`;
  }
  if (caType === CaType.AZURE_AD_CS) {
    return profileDefaultTtlDays
      ? `Remove them to use the profile's default TTL, or replace them with ttl. The Azure ADCS CA applies either only if it has custom validity periods turned on, and otherwise takes the validity from its certificate template.`
      : `Remove them to let the certificate template set the validity, or replace them with ttl if the Azure ADCS CA has custom validity periods turned on.`;
  }
  return `Remove them and pass ttl${profileDefaultTtlDays ? useDefault : ""}.`;
};

/**
 * The TTL that spans a certificate's requested validity, from notBefore (or now) to notAfter, rounded up to whole
 * seconds so "30 days from now", measured a few milliseconds after the request was made, stays 30d rather than 29d.
 */
export const ttlFromValidityDates = ({ notBefore, notAfter }: { notBefore?: Date | null; notAfter: Date }): string => {
  const now = new Date();
  if (notAfter.getTime() <= now.getTime()) {
    throw new BadRequestError({
      message: `notAfter (${notAfter.toISOString()}) must be in the future. The server's current time is ${now.toISOString()}.`
    });
  }
  const spanMs = notAfter.getTime() - (notBefore ?? now).getTime();
  if (spanMs <= 0) {
    throw new BadRequestError({
      message: `notAfter (${notAfter.toISOString()}) must be after notBefore (${notBefore?.toISOString()}).`
    });
  }
  return toExactDurationString(Math.ceil(spanMs / 1000));
};

/**
 * Resolves the effective TTL to use for certificate issuance.
 *
 * Priority order:
 * 1. Request TTL (user explicitly passed)
 * 2. The span of the request's validity dates, when it gives notAfter
 * 3. Profile's defaults.ttlDays (validates against policy max)
 * 4. Flow-specific default (for ACME, EST, etc.)
 * 5. Error - throws if no TTL source is available
 *
 * @param requestTtl - TTL from the certificate request
 * @param validityDates - The request's notBefore/notAfter, passed only by flows that accept them
 * @param profileDefaultTtlDays - Profile's default TTL in days
 * @param policyMaxValidity - Policy's maximum validity (e.g., "365d", "1y")
 * @param flowDefaultTtl - Default TTL for the enrollment flow (e.g., "47d" for ACME, "90d" for EST)
 * @returns The resolved TTL string
 * @throws BadRequestError if profile default TTL exceeds policy max validity
 * @throws BadRequestError if no TTL source is available (for API flows)
 */
export const resolveEffectiveTtl = ({
  requestTtl,
  validityDates,
  profileDefaultTtlDays,
  policyMaxValidity,
  flowDefaultTtl
}: {
  requestTtl?: string;
  validityDates?: { notBefore?: Date | null; notAfter?: Date | null };
  profileDefaultTtlDays?: number | null;
  policyMaxValidity?: string | null;
  flowDefaultTtl: string;
}): string => {
  // Priority 1: Request TTL (user explicitly passed)
  if (requestTtl) {
    return requestTtl;
  }

  // Priority 2: ranked above the profile default because the certificate is signed with the request's notAfter
  // either way, so the recorded TTL and renewal threshold must match those dates.
  if (validityDates?.notAfter) {
    return ttlFromValidityDates({ notBefore: validityDates.notBefore, notAfter: validityDates.notAfter });
  }

  // Priority 3: Profile's defaults.ttlDays
  if (profileDefaultTtlDays) {
    // Validate against policy's maxValidity (catch config drift)
    if (policyMaxValidity) {
      const profileTtlMs = profileDefaultTtlDays * 24 * 60 * 60 * 1000;
      const policyMaxMs = parsePolicyTtl(policyMaxValidity);

      if (profileTtlMs > policyMaxMs) {
        throw new BadRequestError({
          message: `Profile's default TTL (${profileDefaultTtlDays} days) exceeds the policy's maximum validity (${policyMaxValidity}). Please update the profile or policy to fix this configuration mismatch.`
        });
      }
    }
    return `${profileDefaultTtlDays}d`;
  }

  // Priority 4: Flow default (for ACME, EST, etc.)
  if (flowDefaultTtl) {
    return flowDefaultTtl;
  }

  if (!validityDates) {
    throw new BadRequestError({
      message:
        "Certificate issuance requires a validity period. Pass ttl, or set a default TTL on the certificate profile."
    });
  }
  throw new BadRequestError({
    message: validityDates.notBefore
      ? "Certificate issuance requires a validity period. Add notAfter, replace notBefore with ttl, or set a default TTL on the certificate profile."
      : "Certificate issuance requires a validity period. Pass ttl or notAfter, or set a default TTL on the certificate profile."
  });
};

export const getFixedDefaultSubjectAltNames = (defaults: TCertificateProfileDefaults | null | undefined) =>
  defaults?.subjectAltNames?.filter((san) => !isRequestReference(san.value));

/**
 * Applies profile defaults to certificate request
 * Request values always take precedence over defaults.
 * For scalar fields, key-presence distinguishes "omitted" (use default) from "explicitly set/cleared".
 * For keyUsages/extendedKeyUsages/basicConstraints, replace strategy: request array wins entirely if present.
 */
export const applyProfileDefaults = <
  T extends {
    commonName?: string;
    organization?: string;
    organizationalUnit?: string;
    country?: string;
    state?: string;
    locality?: string;
    domainComponents?: string[];
    keyAlgorithm?: string;
    signatureAlgorithm?: string;
    keyUsages?: string[];
    extendedKeyUsages?: string[];
    basicConstraints?: { isCA: boolean; pathLength?: number };
    altNames?: { type: string; value: string }[];
  }
>(
  request: T,
  defaults: TCertificateProfileDefaults | null | undefined
): T => {
  if (!defaults) return request;

  const altNames =
    request.altNames && request.altNames.length > 0 ? request.altNames : getFixedDefaultSubjectAltNames(defaults);

  // For scalar fields, key-presence distinguishes "omitted" (use default) from "explicitly set/cleared".
  // CSR extraction (extractCertificateRequestFromCSR) omits keys for absent fields,
  // while API routes include keys with undefined values for explicitly cleared fields.
  return {
    ...request,
    commonName: "commonName" in request ? request.commonName : defaults.commonName,
    organization: "organization" in request ? request.organization : defaults.organization,
    organizationalUnit: "organizationalUnit" in request ? request.organizationalUnit : defaults.organizationalUnit,
    country: "country" in request ? request.country : defaults.country,
    state: "state" in request ? request.state : defaults.state,
    locality: "locality" in request ? request.locality : defaults.locality,
    domainComponents: "domainComponents" in request ? request.domainComponents : defaults.domainComponents,
    keyAlgorithm: "keyAlgorithm" in request ? request.keyAlgorithm : defaults.keyAlgorithm,
    signatureAlgorithm: "signatureAlgorithm" in request ? request.signatureAlgorithm : defaults.signatureAlgorithm,
    keyUsages: request.keyUsages !== undefined ? request.keyUsages : defaults.keyUsages,
    extendedKeyUsages: request.extendedKeyUsages !== undefined ? request.extendedKeyUsages : defaults.extendedKeyUsages,
    basicConstraints: request.basicConstraints !== undefined ? request.basicConstraints : defaults.basicConstraints,
    altNames
  };
};

export const applyIssuerNameOverride = (
  csrRequest: TCertificateRequest,
  issuerNameOverride: TIssuerNameOverride | undefined,
  profileDefaults: Pick<TCertificateProfileDefaults, "keyUsages" | "extendedKeyUsages"> | null | undefined
): TCertificateRequest =>
  issuerNameOverride
    ? {
        ...pick(csrRequest, ["basicConstraints"]),
        keyUsages: profileDefaults?.keyUsages?.length ? undefined : csrRequest.keyUsages,
        extendedKeyUsages: profileDefaults?.extendedKeyUsages?.length ? undefined : csrRequest.extendedKeyUsages,
        commonName: issuerNameOverride.commonName,
        subjectAlternativeNames: issuerNameOverride.altNames
      }
    : csrRequest;

// The SANs the internal CA signs instead of the CSR's: the request's when set, else the issuer override's.
export const resolveSignedAltNameEntries = (
  altNameEntries: TAltNameEntry[] | undefined,
  issuerNameOverride: TIssuerNameOverride | undefined
) => altNameEntries ?? issuerNameOverride?.altNames;

export const buildIssuanceSubject = (
  csr: string,
  request: Pick<
    TCertificateRequest,
    "commonName" | "organization" | "organizationalUnit" | "country" | "state" | "locality" | "domainComponents"
  >,
  issuerNameOverride: TIssuerNameOverride | undefined
) =>
  issuerNameOverride
    ? createDistinguishedName({
        commonName: request.commonName,
        organization: request.organization,
        ou: request.organizationalUnit,
        country: request.country,
        province: request.state,
        locality: request.locality,
        domainComponents: request.domainComponents
      })
    : buildSubjectOverrideForCsr(csr, request);
export const applyCommonNameDefaultSan = ({
  defaults,
  enrollmentType,
  commonName: requestedCommonName,
  csrCommonName,
  subjectAlternativeNames,
  requestedSubjectAlternativeNames = subjectAlternativeNames,
  isCsrSignedAsSent = false
}: {
  defaults: TCertificateProfileDefaults | null | undefined;
  enrollmentType: EnrollmentType;
  commonName?: string | null;
  csrCommonName?: string | null;
  subjectAlternativeNames?: TAltNameEntry[];
  requestedSubjectAlternativeNames?: TAltNameEntry[];
  isCsrSignedAsSent?: boolean;
}): {
  subjectAlternativeNames?: TAltNameEntry[];
  altNameEntries?: TAltNameEntry[];
} => {
  const isAcme = enrollmentType === EnrollmentType.ACME;
  const commonName = isAcme ? csrCommonName : requestedCommonName;
  if (!commonName || isCsrSignedAsSent || requestedSubjectAlternativeNames?.length) {
    return { subjectAlternativeNames };
  }

  const subjectAlternativeNamesWithCommonName = (defaults?.subjectAltNames ?? [])
    .filter(({ type, value }) => value === RequestReference.CommonName && (!isAcme || ACME_SAN_TYPES.includes(type)))
    .reduce<TAltNameEntry[]>((sans, { type }) => {
      const san = { type, value: commonName };
      return isValidSanValue(type, commonName) && !includesSan(sans, san) ? [...sans, san] : sans;
    }, subjectAlternativeNames ?? []);

  if (subjectAlternativeNamesWithCommonName.length === (subjectAlternativeNames?.length ?? 0)) {
    return { subjectAlternativeNames };
  }
  return {
    subjectAlternativeNames: subjectAlternativeNamesWithCommonName,
    altNameEntries: subjectAlternativeNamesWithCommonName
  };
};

export const toCommonNameDefaults = (types: CertSubjectAlternativeNameType[]): TCertificateProfileDefaults => ({
  subjectAltNames: [...new Set(types)].map((type) => ({
    type,
    value: RequestReference.CommonName
  }))
});

export const getSubjectAltNameTypes = (
  sanExtension: x509.Extension | null | undefined
): CertSubjectAlternativeNameType[] => {
  if (!sanExtension) return [];
  try {
    return new x509.GeneralNames(sanExtension.value).items.flatMap((name) => {
      try {
        return [mapLegacyAltNameType(name.type as TAltNameType)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
};

export const getCommonNameCopySubjectAltNames = ({
  issuedSubjectAltNames,
  enrollmentType,
  csr,
  isCsrSignedAsSent
}: {
  issuedSubjectAltNames: x509.Extension | null | undefined;
  enrollmentType: EnrollmentType;
  csr: string;
  isCsrSignedAsSent?: boolean;
}): x509.Extension | null => {
  const issuedTypes = getSubjectAltNameTypes(issuedSubjectAltNames);
  if (!issuedTypes.length) return null;
  const defaults = toCommonNameDefaults(issuedTypes);

  let csrRequest: ReturnType<typeof extractCertificateRequestFromCSR>;
  try {
    csrRequest = extractCertificateRequestFromCSR(csr);
  } catch {
    return null;
  }
  if (csrRequest.subjectAlternativeNames?.length) return null;

  const { altNameEntries } = applyCommonNameDefaultSan({
    defaults,
    enrollmentType,
    commonName: csrRequest.commonName,
    csrCommonName: csrRequest.commonName,
    subjectAlternativeNames: [],
    isCsrSignedAsSent
  });
  return altNameEntries?.length ? new x509.SubjectAlternativeNameExtension(toAltNameMappings(altNameEntries)) : null;
};

export const parseKeyUsages = (keyUsages: unknown): CertKeyUsageType[] => {
  if (!keyUsages) return [];

  const validKeyUsages = [...Object.values(CertKeyUsageType), ...Object.values(CertKeyUsage)] as string[];

  const normalize = (usage: string): CertKeyUsageType | null => {
    if (validKeyUsages.includes(usage)) {
      return mapLegacyKeyUsageToStandard(usage as CertKeyUsageType);
    }
    return null;
  };

  let raw: string[];

  if (Array.isArray(keyUsages)) {
    raw = keyUsages.filter((u): u is string => typeof u === "string");
  } else if (typeof keyUsages === "string") {
    raw = keyUsages.split(",").map((u) => u.trim());
  } else {
    return [];
  }

  return raw.map((u) => normalize(u)).filter((u): u is CertKeyUsageType => u !== null);
};

export const parseExtendedKeyUsages = (extendedKeyUsages: unknown): CertExtendedKeyUsageType[] => {
  if (!extendedKeyUsages) return [];

  const validExtendedKeyUsages = [
    ...Object.values(CertExtendedKeyUsageType),
    ...Object.values(CertExtendedKeyUsage)
  ] as string[];

  const normalize = (usage: string): CertExtendedKeyUsageType | null => {
    if (validExtendedKeyUsages.includes(usage)) {
      return mapLegacyExtendedKeyUsageToStandard(usage as CertExtendedKeyUsageType);
    }
    return null;
  };

  let raw: string[];

  if (Array.isArray(extendedKeyUsages)) {
    raw = extendedKeyUsages.filter((u): u is string => typeof u === "string");
  } else if (typeof extendedKeyUsages === "string") {
    raw = extendedKeyUsages.split(",").map((u) => u.trim());
  } else {
    return [];
  }

  return raw.map((u) => normalize(u)).filter((u): u is CertExtendedKeyUsageType => u !== null);
};

type TExternalCaIssuancePreflightInput = {
  keyAlgorithm?: string | null;
  altNames?: { type: CertSubjectAlternativeNameType; value: string }[];
  commonName?: string | null;
  ttl?: string | null;
};

const EXTERNAL_CA_ISSUANCE_INPUT_VALIDATORS: Record<
  CaType,
  ((input: TExternalCaIssuancePreflightInput) => void) | null
> = {
  [CaType.INTERNAL]: null,
  [CaType.ACME]: null,
  [CaType.AZURE_AD_CS]: null,
  [CaType.AWS_PCA]: null,
  [CaType.ADCS]: null,
  [CaType.DIGICERT]: null,
  [CaType.VENAFI_TPP]: null,
  [CaType.AWS_ACM_PUBLIC_CA]: null,
  [CaType.GODADDY]: validateGoDaddyIssuanceInputs,
  [CaType.ZEROSSL]: validateZeroSslIssuanceInputs,
  [CaType.GCP_CAS]: validateGcpCasIssuanceInputs
};

export const validateExternalCaIssuanceInputs = (
  caType: CaType | undefined,
  {
    csr,
    keyAlgorithm,
    altNames,
    commonName,
    ttl
  }: {
    csr?: string | null;
    keyAlgorithm?: string | null;
    altNames?: { type: CertSubjectAlternativeNameType; value: string }[];
    commonName?: string | null;
    ttl?: string | null;
  }
) => {
  if (!caType) return;
  const validator = EXTERNAL_CA_ISSUANCE_INPUT_VALIDATORS[caType];
  if (!validator) return;

  const csrDerived = csr ? extractCertificateRequestFromCSR(csr) : undefined;
  validator({
    keyAlgorithm: csr ? extractAlgorithmsFromCSR(csr).keyAlgorithm : keyAlgorithm,
    altNames: csrDerived?.subjectAlternativeNames ?? altNames,
    commonName: csrDerived?.commonName ?? commonName,
    ttl
  });
};
