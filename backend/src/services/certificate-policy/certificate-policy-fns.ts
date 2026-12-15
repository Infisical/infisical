import RE2 from "re2";
import { z } from "zod";

import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { isValidIp } from "@app/lib/ip";
import { isFQDN } from "@app/lib/validator/validate-url";

import {
  CertSubjectAlternativeNameType,
  CertSubjectAttributeType,
  POLICY_KEY_ALGORITHM_TO_REQUEST,
  POLICY_SIGNATURE_ALGORITHM_TO_REQUEST
} from "../certificate-common/certificate-constants";
import {
  hasNonAscii,
  toAsciiSanPattern,
  toIriSanPattern,
  toIriSanValue,
  toStandardIpAddress,
  toUnicodeSanPattern,
  toUnicodeSanValue
} from "../certificate-common/certificate-idn-fns";
import { TCertificatePolicy, TSubjectRule } from "./certificate-policy-types";

// Policy durations read m as months of 30 days, unlike ms(), where m means minutes.
export const parsePolicyTtl = (ttl: string): number => {
  const match = new RE2("^(\\d+)([dmyh])$").exec(ttl);
  if (!match) {
    throw new BadRequestError({
      message: `TTL '${ttl}' is not in a supported format. Use a number followed by h, d or y, such as 24h, 90d or 1y.`
    });
  }

  const unitMs = {
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
    m: 30 * 24 * 60 * 60 * 1000,
    y: 365 * 24 * 60 * 60 * 1000
  };
  return parseInt(match[1], 10) * unitMs[match[2] as keyof typeof unitMs];
};

export const describeTtlExceedsMax = (ttl: string, maxWithDays: string, requestableMax: string | undefined) =>
  `Requested validity '${ttl}' exceeds the policy's maximum of ${maxWithDays}. Request a TTL of ${requestableMax} or less`;

export const isWildcardPattern = (value: string): boolean => value.includes("*");

const createWildcardRegex = (pattern: string): RE2 => {
  const escapeRegex = new RE2(/[.+?^${}()|[\]\\]/g);
  const wildcardRegex = new RE2(/\*/g);
  return new RE2(`^${pattern.replace(escapeRegex, "\\$&").replace(wildcardRegex, ".*")}$`);
};

// both sides must already be normalized by the caller (lower-cased, or URI-normalized for URI SANs)
export const matchesNormalizedPattern = (value: string, pattern: string): boolean => {
  if (!isWildcardPattern(pattern)) {
    return pattern === value;
  }

  try {
    return createWildcardRegex(pattern).test(value);
  } catch {
    return pattern === value;
  }
};

// A URI pattern whose host can't be located (`*://bücher.example/*`) can't be converted, so it is also
// matched as written against the URI's Unicode form.
const matchesIriForm = (value: string, pattern: string, normalize: (input: string) => string): boolean => {
  const iri = toIriSanValue(value);
  return iri !== undefined && matchesNormalizedPattern(normalize(iri), normalize(toIriSanPattern(pattern)));
};

/**
 * Matches a name, in the ASCII form requests are checked in, against a policy pattern that may be
 * written with Unicode domain labels. Those are converted to punycode, except a label holding a
 * wildcard, which has no punycode form, so the pattern is also matched as written against the name's
 * Unicode spelling.
 */
const matchesNamePattern = ({
  type,
  value,
  pattern,
  normalize
}: {
  type: string;
  value: string;
  pattern: string;
  normalize: (input: string) => string;
}): boolean =>
  matchesNormalizedPattern(normalize(value), normalize(toAsciiSanPattern(type, pattern))) ||
  (hasNonAscii(pattern) &&
    (matchesNormalizedPattern(
      normalize(toUnicodeSanValue(type, value)),
      normalize(toUnicodeSanPattern(type, pattern))
    ) ||
      (type === CertSubjectAlternativeNameType.URI && matchesIriForm(value, pattern, normalize))));

export const isDomainComponentRule = (rule: TSubjectRule): boolean =>
  rule.type === CertSubjectAttributeType.DOMAIN_COMPONENT;

const formatDomainComponentSequence = (sequence: string[]): string =>
  sequence.map((component) => `DC=${component}`).join(",");

const parseDomainComponentSequence = (value: string): string[] =>
  value
    .split(",")
    .map((component) => component.trim())
    .filter((component) => component.length > 0);

const formatDomainComponentSequences = (sequences: string[][]): string =>
  sequences.map((sequence) => `'${formatDomainComponentSequence(sequence)}'`).join(", ");

const matchesDomainComponentSequence = (requestSequence: string[], policySequence: string[]): boolean =>
  requestSequence.length === policySequence.length &&
  requestSequence.every((component, index) =>
    matchesNamePattern({
      type: CertSubjectAlternativeNameType.DNS_NAME,
      value: component,
      pattern: policySequence[index],
      normalize: (input) => input.toLowerCase()
    })
  );

const matchesAnySequence = (requestSequence: string[], policySequences: string[][]): boolean =>
  policySequences.some((policySequence) => matchesDomainComponentSequence(requestSequence, policySequence));

const containsSequence = (requestSequence: string[], policySequence: string[]): boolean => {
  if (policySequence.length === 0 || policySequence.length > requestSequence.length) return false;

  return requestSequence.some(
    (_, offset) =>
      offset + policySequence.length <= requestSequence.length &&
      matchesDomainComponentSequence(requestSequence.slice(offset, offset + policySequence.length), policySequence)
  );
};

const containsAnySequence = (requestSequence: string[], policySequences: string[][]): boolean =>
  policySequences.some((policySequence) => containsSequence(requestSequence, policySequence));

const ORDER_NOTE =
  "Domain components are order-sensitive, so they must appear in the same order as the policy sequence.";

const reversalHint = (requestSequence: string[], policySequences: string[][]): string => {
  const reversed = [...requestSequence].reverse();
  if (requestSequence.length < 2 || !matchesAnySequence(reversed, policySequences)) {
    return "";
  }
  return " The same components in the opposite order would match, so check which end the client encoded first.";
};

const RULE_FIELDS = ["allowed", "required", "denied"] as const;

const isReadableValueList = (values: unknown): values is string[] =>
  values === undefined ||
  (Array.isArray(values) &&
    values.every(
      (value) => typeof value === "string" && value.split(",").every((component) => component.trim().length > 0)
    ));

export const validateDomainComponentsAgainstRule = ({
  requestDomainComponents,
  rule,
  skipRequired = false
}: {
  requestDomainComponents: string[];
  rule: TSubjectRule;
  skipRequired?: boolean;
}): string[] => {
  // an unreadable rule is refused rather than treated as no constraint
  if (!RULE_FIELDS.every((field) => isReadableValueList(rule[field]))) {
    return [
      `The ${CertSubjectAttributeType.DOMAIN_COMPONENT} rule on this policy is malformed and cannot be evaluated. Edit the policy's domain component rule before issuing against it.`
    ];
  }

  const sequencesOf = (values: string[] = []) => values.map(parseDomainComponentSequence);

  const allowed = sequencesOf(rule.allowed);
  const required = sequencesOf(rule.required);
  const denied = sequencesOf(rule.denied);

  const errors: string[] = [];
  const hasDomainComponents = requestDomainComponents.length > 0;
  const requestSequence = formatDomainComponentSequence(requestDomainComponents);

  const isDenied = hasDomainComponents && containsAnySequence(requestDomainComponents, denied);
  if (isDenied) {
    errors.push(
      `Domain components '${requestSequence}' are denied by this policy. Denied sequences: ${formatDomainComponentSequences(denied)}`
    );
  }

  const satisfiesRequired = required.length > 0 && matchesAnySequence(requestDomainComponents, required);
  if (!skipRequired && required.length > 0 && !satisfiesRequired) {
    errors.push(
      hasDomainComponents
        ? `Domain components '${requestSequence}' do not match any required sequence: ${formatDomainComponentSequences(required)}. ${ORDER_NOTE}${reversalHint(requestDomainComponents, required)}`
        : `The request is missing the required ${CertSubjectAttributeType.DOMAIN_COMPONENT} attribute. This policy requires one of: ${formatDomainComponentSequences(required)}`
    );
  }

  const needsAllowedCheck = !isDenied && !satisfiesRequired && hasDomainComponents && allowed.length > 0;
  if (needsAllowedCheck && !matchesAnySequence(requestDomainComponents, allowed)) {
    errors.push(
      `Domain components '${requestSequence}' are not allowed by this policy. Allowed sequences: ${formatDomainComponentSequences(allowed)}. ${ORDER_NOTE}${reversalHint(requestDomainComponents, allowed)}`
    );
  }

  return errors;
};

const ASCII_ONLY_REGEX = new RE2("^[\\x21-\\x7E]+$");
const MAX_DNS_NAME_LENGTH = 253;

const isDnsHostname = (value: string): boolean =>
  ASCII_ONLY_REGEX.test(value) &&
  !isValidIp(value) &&
  value.length <= MAX_DNS_NAME_LENGTH &&
  isFQDN(value, {
    allow_wildcard: true,
    require_tld: false,
    allow_underscores: true,
    allow_trailing_dot: true,
    allow_numeric_tld: true
  });

const isEmailAddress = (value: string): boolean => z.string().email().safeParse(value).success;

const SAN_VALUE_VALIDATORS: Record<CertSubjectAlternativeNameType, (value: string) => boolean> = {
  [CertSubjectAlternativeNameType.DNS_NAME]: isDnsHostname,
  [CertSubjectAlternativeNameType.IP_ADDRESS]: isValidIp,
  [CertSubjectAlternativeNameType.EMAIL]: isEmailAddress,
  [CertSubjectAlternativeNameType.UPN]: isEmailAddress,
  [CertSubjectAlternativeNameType.URI]: (value) => z.string().url().safeParse(value).success
};

export const isValidSanValue = (type: CertSubjectAlternativeNameType, value: string): boolean =>
  SAN_VALUE_VALIDATORS[type](value);

const normalizeUriForComparison = (value: string): string => {
  const match = new RE2("^([a-zA-Z][a-zA-Z0-9+.-]*://[^/?#]*)([/?#].*)?$").exec(value);
  if (!match) {
    return value;
  }
  return `${match[1].toLowerCase()}${match[2] ?? ""}`;
};

const TRAILING_DOT_REGEX = new RE2("\\.$");

const canonicalIp = (value: string): string => (toStandardIpAddress(value) ?? value).toLowerCase();

const IPV6_COMPRESSION = "::";
const IPV6_GROUP_COUNT = 8;

// `2001:db8::1` as `2001:db8:0:0:0:0:0:1`, so a wildcard rule that spells out zero groups still matches.
const expandIpv6 = (standardAddress: string): string => {
  if (!standardAddress.includes(IPV6_COMPRESSION)) return standardAddress;
  const [head, tail] = standardAddress.split(IPV6_COMPRESSION).map((part) => (part ? part.split(":") : []));
  const zeros = Array.from({ length: IPV6_GROUP_COUNT - head.length - tail.length }, () => "0");
  return [...head, ...zeros, ...tail].join(":");
};

const IP_PATTERN_PART_REGEX = new RE2("^[0-9a-f]+$");
const LEADING_ZEROS_REGEX = new RE2("^0+");

// Request addresses arrive without leading zeros, so a wildcard rule loses them too (`010.0.0.*` as
// `10.0.0.*`, `2001:0db8:*` as `2001:db8:*`). A part holding the wildcard is left as written.
const stripIpPatternPadding = (pattern: string): string =>
  pattern
    .split(":")
    .map((group) =>
      group
        .split(".")
        .map((part) => (IP_PATTERN_PART_REGEX.test(part) ? part.replace(LEADING_ZEROS_REGEX, "") || "0" : part))
        .join(".")
    )
    .join(":");

// An address is matched in its standard form. A wildcard rule is not an address, so it is matched
// against the address compressed and expanded, and as written for a value that isn't an address.
const matchesIpSanPattern = (value: string, pattern: string): boolean => {
  const loweredPattern = pattern.toLowerCase();
  if (!isWildcardPattern(pattern)) {
    return canonicalIp(value) === canonicalIp(pattern) || value.toLowerCase() === loweredPattern;
  }
  const address = toStandardIpAddress(value);
  const spellings = address ? [address, expandIpv6(address)] : [value.toLowerCase()];
  const patterns = [stripIpPatternPadding(loweredPattern), loweredPattern];
  return spellings.some((spelling) => patterns.some((candidate) => matchesNormalizedPattern(spelling, candidate)));
};

const normalizeSanValue = (sanType: string, value: string): string => {
  if (sanType === CertSubjectAlternativeNameType.URI) return normalizeUriForComparison(value);
  if (sanType === CertSubjectAlternativeNameType.IP_ADDRESS) return canonicalIp(value);
  if (sanType === CertSubjectAlternativeNameType.DNS_NAME) return value.toLowerCase().replace(TRAILING_DOT_REGEX, "");
  return value.toLowerCase();
};

const isSameSanValue = (sanType: string, value: string, other: string): boolean =>
  normalizeSanValue(sanType, value) === normalizeSanValue(sanType, other);

type TSubjectAlternativeName = { type: CertSubjectAlternativeNameType; value: string };

export const includesSan = (
  subjectAlternativeNames: TSubjectAlternativeName[] | null | undefined,
  san: TSubjectAlternativeName
): boolean =>
  Boolean(
    subjectAlternativeNames?.some(
      (existing) => existing.type === san.type && isSameSanValue(san.type, existing.value, san.value)
    )
  );

export enum RequestReference {
  CommonName = "{{request.commonName}}"
}

const COMMON_NAME_REFERENCE_LABEL = "common name";

const REQUEST_REFERENCE_OPENING = "{{";

export const isRequestReference = (value: string): value is RequestReference =>
  (Object.values(RequestReference) as string[]).includes(value);

const hasRequestReferenceSyntax = (value: string): boolean => value.includes(REQUEST_REFERENCE_OPENING);

export const isUnknownRequestReference = (value: string): boolean =>
  hasRequestReferenceSyntax(value) && !isRequestReference(value);

const normalizeSanForPatternMatch = (sanType: string, value: string): string =>
  sanType === CertSubjectAlternativeNameType.URI ? normalizeUriForComparison(value) : value.toLowerCase();

// SANs are matched in punycode, so the common name they are compared with is too.
export const matchesSanRuleValue = ({
  sanType,
  sanValue,
  ruleValue,
  commonName
}: {
  sanType: string;
  sanValue: string;
  ruleValue: string;
  commonName?: string | null;
}): boolean => {
  if (ruleValue === RequestReference.CommonName) {
    return commonName ? isSameSanValue(sanType, sanValue, toAsciiSanPattern(sanType, commonName)) : false;
  }
  if (sanType === CertSubjectAlternativeNameType.IP_ADDRESS) return matchesIpSanPattern(sanValue, ruleValue);
  return matchesNamePattern({
    type: sanType,
    value: sanValue,
    pattern: ruleValue,
    normalize: (input) => normalizeSanForPatternMatch(sanType, input)
  });
};

// Literal policy values are quoted so a value's own trailing period survives joinPolicyViolations.
const quotePolicyValue = (value: string): string => `'${value}'`;

export const quotePolicyValues = (values: string[]): string => values.map(quotePolicyValue).join(", ");

const formatSanRuleValue = (ruleValue: string, commonName?: string | null): string => {
  if (ruleValue !== RequestReference.CommonName) return quotePolicyValue(ruleValue);
  return commonName
    ? `the ${COMMON_NAME_REFERENCE_LABEL} '${commonName}'`
    : `the ${COMMON_NAME_REFERENCE_LABEL} (the request has none)`;
};

export const describeMissingRequiredSan = (sanType: string, ruleValue: string, commonName?: string | null): string => {
  if (ruleValue !== RequestReference.CommonName) {
    return `The request has no ${sanType} SAN matching the required pattern '${ruleValue}'. Add one to the request`;
  }
  return commonName
    ? `The request has no ${sanType} SAN equal to the ${COMMON_NAME_REFERENCE_LABEL} '${commonName}'. Add one to the request`
    : `This policy requires a ${sanType} SAN equal to the ${COMMON_NAME_REFERENCE_LABEL}, but the request has no ${COMMON_NAME_REFERENCE_LABEL}`;
};

export const describeDeniedSan = (sanType: string, sanValue: string, ruleValue: string): string =>
  ruleValue !== RequestReference.CommonName
    ? `${sanType} SAN '${sanValue}' matches the denied pattern '${ruleValue}'. Remove it from the request, or from the profile's default SANs if a default added it`
    : `${sanType} SAN '${sanValue}' is denied by this policy because it equals the ${COMMON_NAME_REFERENCE_LABEL}. Remove it from the request, or from the profile's default SANs if a default added it.`;

export const describeValueNotAllowed = ({
  fieldName,
  value,
  describedValue = quotePolicyValue(value),
  allowedValues,
  hasPatterns,
  formatValue = quotePolicyValue
}: {
  fieldName: string;
  value: string;
  describedValue?: string;
  allowedValues: string[];
  hasPatterns: boolean;
  formatValue?: (allowedValue: string) => string;
}): string => {
  const allowed = allowedValues.map(formatValue).join(", ");
  return hasPatterns
    ? `${fieldName} value ${describedValue} does not match allowed patterns: ${allowed}`
    : `${fieldName} value ${describedValue} is not in the allowed values: ${allowed}`;
};

// One violation per SAN type, so the allowed list is written once however many of the request's SANs it rejects.
export const describeDisallowedSans = (
  sanType: string,
  sanValues: string[],
  allowed: string[],
  commonName?: string | null
): string => {
  const formatValue = (ruleValue: string) => formatSanRuleValue(ruleValue, commonName);
  const hasPatterns = allowed.some((ruleValue) => isRequestReference(ruleValue) || isWildcardPattern(ruleValue));
  if (sanValues.length === 1) {
    return describeValueNotAllowed({
      fieldName: `${sanType} SAN`,
      value: sanValues[0],
      allowedValues: allowed,
      formatValue,
      hasPatterns
    });
  }
  const values = quotePolicyValues(sanValues);
  const allowedList = allowed.map(formatValue).join(", ");
  return hasPatterns
    ? `${sanType} SAN values ${values} do not match allowed patterns: ${allowedList}`
    : `${sanType} SAN values ${values} are not in the allowed values: ${allowedList}`;
};

const allowsCommonName = (policy: Pick<TCertificatePolicy, "subject">): boolean => {
  if (!policy.subject) return true;
  const commonNameRule = policy.subject.find((rule) => rule.type === CertSubjectAttributeType.COMMON_NAME);
  return Boolean(commonNameRule?.allowed || commonNameRule?.required);
};

export const describeCommonNameSanRuleWithoutCommonName = (
  policy: Pick<TCertificatePolicy, "subject" | "sans">
): string | undefined => {
  const referencesCommonName = policy.sans?.some((rule) =>
    [rule.allowed, rule.required, rule.denied].some((ruleValues) => ruleValues?.includes(RequestReference.CommonName))
  );
  if (!referencesCommonName || allowsCommonName(policy)) return undefined;
  return `To use "Same as common name" (${RequestReference.CommonName}) in a SAN rule, allow a common name in the policy's subject rules.`;
};

export const describeUnsupportedCommonNameDefaultSans = (
  policy: Pick<TCertificatePolicy, "subject" | "sans">,
  defaultSans: TSubjectAlternativeName[]
): string | undefined => {
  const referenceTypes = defaultSans.filter((san) => san.value === RequestReference.CommonName).map((san) => san.type);
  if (!referenceTypes.length) return undefined;

  if (!allowsCommonName(policy)) {
    return `The default SAN "Same as common name" (${RequestReference.CommonName}) needs a common name, but this profile's policy does not allow one. Allow a common name in the policy, or remove that default SAN.`;
  }

  const refusedTypes = [...new Set(referenceTypes)].filter(
    (type) => policy.sans && !policy.sans.some((rule) => rule.type === type)
  );
  if (refusedTypes.length) {
    return `The default SAN "Same as common name" (${RequestReference.CommonName}) is set for ${refusedTypes.join(", ")}, but this profile's policy does not allow that SAN type. Add a rule for it to the policy, or remove that default SAN.`;
  }

  const deniedTypes = [...new Set(referenceTypes)].filter((type) =>
    policy.sans?.some((rule) => rule.type === type && rule.denied?.includes(RequestReference.CommonName))
  );
  if (deniedTypes.length) {
    return `The default SAN "Same as common name" (${RequestReference.CommonName}) is set for ${deniedTypes.join(", ")}, but this profile's policy denies a SAN equal to the common name for that type. Remove the default SAN, or the denied value from the policy.`;
  }

  return undefined;
};

export const findMissingPolicyAlgorithmViolations = (
  policy: Pick<TCertificatePolicy, "algorithms"> | null | undefined,
  { keyAlgorithm, signatureAlgorithm }: { keyAlgorithm?: string | null; signatureAlgorithm?: string | null },
  { isStoredRequest = false }: { isStoredRequest?: boolean } = {}
): string[] => {
  const violations: string[] = [];
  const fixFor = (field: string, label: string) =>
    isStoredRequest
      ? `This request was saved without one, so submit a new request that sets ${field}.`
      : `Add ${field} to the request, or set a default ${label} on the certificate profile.`;
  if (policy?.algorithms?.keyAlgorithm && !keyAlgorithm) {
    violations.push(
      `The certificate policy restricts key algorithms, so the request must set one. ${fixFor("keyAlgorithm", "key algorithm")} Allowed key algorithms: ${policy.algorithms.keyAlgorithm.map((algorithm) => POLICY_KEY_ALGORITHM_TO_REQUEST[algorithm] ?? algorithm).join(", ")}`
    );
  }
  if (policy?.algorithms?.signature && !signatureAlgorithm) {
    violations.push(
      `The certificate policy restricts signature algorithms, so the request must set one. ${fixFor("signatureAlgorithm", "signature algorithm")} Allowed signature algorithms: ${policy.algorithms.signature.map((algorithm) => POLICY_SIGNATURE_ALGORITHM_TO_REQUEST[algorithm] ?? algorithm).join(", ")}`
    );
  }
  return violations;
};

// Violations are joined into one sentence, so a violation's own closing period is dropped.
export const joinPolicyViolations = (errors: string[]): string =>
  `${errors.map((error) => error.replace(/\.$/, "")).join("; ")}.`;

export const describePolicyViolations = (errors: string[]): string =>
  `Certificate request does not meet the certificate policy: ${joinPolicyViolations(errors)}`;

export const certificatePolicyNotFoundError = (policyId: string) =>
  new NotFoundError({
    message: `Certificate policy with ID '${policyId}' not found. List your organization's certificate policies with GET /api/v1/cert-manager/certificate-policies to find the right ID.`
  });
