import {
  CertSubjectAlternativeNameType,
  CertSubjectAttributeType,
  formatRequestReferenceValue,
  formatSANType,
  isRequestReference,
  MS_APPLICATION_POLICIES_OID,
  OID_PATTERN_SOURCE,
  withIndefiniteArticle,
  TCertRequestReferenceValues,
  validateCustomExtensionValue
} from "@app/helpers/certificateConstants";
import {
  SUBJECT_ATTRIBUTE_LABELS,
  SubjectAltName,
  SubjectAttribute
} from "@app/helpers/certificateUtils";
import { isIPv6 } from "@app/helpers/ip";
import {
  TCertificatePolicy,
  TCertificatePolicyRule,
  TSubjectRule
} from "@app/hooks/api/certificatePolicies";

type SanRule = NonNullable<TCertificatePolicyRule["sans"]>[number];

type ValueRule = {
  allowed?: string[];
  required?: string[];
  denied?: string[];
};

const MAX_LISTED_PATTERNS = 6;

const formatPatterns = (patterns: string[]): string => {
  const shown = patterns.slice(0, MAX_LISTED_PATTERNS).map(formatRequestReferenceValue);
  const remaining = patterns.length - shown.length;
  return remaining > 0 ? `${shown.join(", ")} (+${remaining} more)` : shown.join(", ");
};

/**
 * Hints carry the policy editor's own words (Require / Allow / Deny) so a requester can line the
 * constraint up against the rule that produced it. Each constraint gets its own line, and a line
 * ends on the pattern list rather than a period, because a trailing period reads as part of a
 * domain name ("dawg.com." is a valid FQDN).
 */
const labelledLine = (label: "Required" | "Allowed" | "Denied", patterns: string[]): string =>
  `${label}: ${formatPatterns(patterns)}`;

const patternClause = (verb: string, connector: string, patterns: string[]): string =>
  patterns.length === 1
    ? `${verb} ${formatRequestReferenceValue(patterns[0])}`
    : `${verb} ${connector}: ${formatPatterns(patterns)}`;

const isWildcardPattern = (pattern: string) => pattern.includes("*");

const SINGLE_OID_PATTERN = new RegExp(`^${OID_PATTERN_SOURCE}$`);

// Mirrors validateCustomExtensionPolicy in backend/src/services/certificate-policy/certificate-policy-service.ts.
export const validateCustomExtensionPattern = (oid: string, pattern: string) => {
  if (oid === MS_APPLICATION_POLICIES_OID && pattern.includes(",")) {
    return "Enter one OID per rule entry, because the rule checks each OID in the list on its own";
  }
  if (isWildcardPattern(pattern)) return null;
  if (oid === MS_APPLICATION_POLICIES_OID && !SINGLE_OID_PATTERN.test(pattern)) {
    return "Enter a single OID with no spaces, for example 1.3.6.1.5.5.7.3.1";
  }
  return validateCustomExtensionValue(oid, pattern);
};

// Mirrors matchesNormalizedPattern in backend/src/services/certificate-policy/certificate-policy-fns.ts.
// Both sides must already be normalized by the caller.
const matchesNormalizedPattern = (value: string, pattern: string): boolean => {
  if (!isWildcardPattern(pattern)) return pattern === value;

  try {
    const expression = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${expression}$`).test(value);
  } catch {
    return pattern === value;
  }
};

const normalizeUri = (value: string): string => {
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)([/?#].*)?$/.exec(value);
  if (!match) return value;
  return `${match[1].toLowerCase()}${match[2] ?? ""}`;
};

const normalizeValue = (value: string, isUri: boolean) =>
  isUri ? normalizeUri(value) : value.toLowerCase();

// Mirrors toStandardIpAddress in backend/src/services/certificate-common/certificate-idn-fns.ts and the
// IP matching in backend/src/services/certificate-policy/certificate-policy-fns.ts.
const ZERO_PADDED_IPV4_REGEX = /^\d{1,3}(\.\d{1,3}){3}$/;

const toStandardIpAddress = (value: string): string | undefined => {
  if (ZERO_PADDED_IPV4_REGEX.test(value)) {
    const octets = value.split(".").map(Number);
    return octets.every((octet) => octet <= 255) ? octets.join(".") : undefined;
  }
  if (!isIPv6(value)) return undefined;
  try {
    return new URL(`http://[${value}]`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
};

const canonicalIp = (value: string): string => (toStandardIpAddress(value) ?? value).toLowerCase();

const expandIpv6 = (standardAddress: string): string => {
  if (!standardAddress.includes("::")) return standardAddress;
  const [head, tail] = standardAddress.split("::").map((part) => (part ? part.split(":") : []));
  const zeros = Array.from({ length: 8 - head.length - tail.length }, () => "0");
  return [...head, ...zeros, ...tail].join(":");
};

const stripIpPatternPadding = (pattern: string): string =>
  pattern
    .split(":")
    .map((group) =>
      group
        .split(".")
        .map((part) => (/^[0-9a-f]+$/.test(part) ? part.replace(/^0+/, "") || "0" : part))
        .join(".")
    )
    .join(":");

const matchesIpPattern = (value: string, pattern: string): boolean => {
  const loweredPattern = pattern.toLowerCase();
  if (!isWildcardPattern(pattern)) {
    return canonicalIp(value) === canonicalIp(pattern) || value.toLowerCase() === loweredPattern;
  }
  const address = toStandardIpAddress(value);
  const spellings = address ? [address, expandIpv6(address)] : [value.toLowerCase()];
  const patterns = [stripIpPatternPadding(loweredPattern), loweredPattern];
  return spellings.some((spelling) =>
    patterns.some((candidate) => matchesNormalizedPattern(spelling, candidate))
  );
};

export const normalizeSanValue = (value: string, sanType?: CertSubjectAlternativeNameType) => {
  if (sanType === CertSubjectAlternativeNameType.URI) return normalizeUri(value);
  if (sanType === CertSubjectAlternativeNameType.IP_ADDRESS) return canonicalIp(value);
  if (sanType === CertSubjectAlternativeNameType.DNS_NAME)
    return value.toLowerCase().replace(/\.$/, "");
  return value.toLowerCase();
};

const NON_ASCII_REGEX = /[\u0080-\u{10FFFF}]/u;
// Only plain domain characters, so the URL parser's own handling of other characters can't change the name.
const DOMAIN_LIKE_REGEX = /^[^\s/?#\\:@%[\]]+$/;

// The xn-- form the API converts a DNS name or email domain to before its policy check
// (toAsciiSans in backend/src/services/certificate-common/certificate-idn-fns.ts). A label holding a
// wildcard has no xn-- form and stays as written; a name that can't be converted is returned as given.
const toAsciiDomain = (domain: string): string => {
  if (!NON_ASCII_REGEX.test(domain) || !DOMAIN_LIKE_REGEX.test(domain)) return domain;
  return domain
    .split(".")
    .map((label) => {
      if (label.includes("*") || !NON_ASCII_REGEX.test(label)) return label;
      try {
        // A numeric last label would be read as an IPv4 address ("１２３" as "0.0.0.123").
        const host = new URL(`http://${label}.a`).hostname;
        return host.endsWith(".a") ? host.slice(0, -2) : label;
      } catch {
        return label;
      }
    })
    .join(".");
};

const NON_ASCII_RUN_REGEX = /[\u0080-\u{10FFFF}]+/gu;
// The scheme may hold a wildcard so the host of a rule like `*://bücher.example/*` is still converted.
const URI_AUTHORITY_REGEX = /^([a-zA-Z*][a-zA-Z0-9+.*-]*:\/\/)([^/?#]*)([\s\S]*)$/;
const URI_HOST_REGEX = /^((?:[^@]*@)?)(\[[^\]]*\]|[^:]*)([\s\S]*)$/;

const percentEncodeNonAscii = (part: string) =>
  part.replace(NON_ASCII_RUN_REGEX, (run) => encodeURIComponent(run));

// The form the API converts a URI to: the host in xn-- form and other non-ASCII characters
// percent-encoded (toAsciiUri in backend/src/services/certificate-common/certificate-idn-fns.ts).
const toAsciiUri = (uri: string): string => {
  if (!NON_ASCII_REGEX.test(uri)) return uri;
  try {
    const authorityMatch = URI_AUTHORITY_REGEX.exec(uri);
    if (!authorityMatch) return percentEncodeNonAscii(uri);
    const [, scheme, authority, rest] = authorityMatch;
    const [, userInfo, host, port] = URI_HOST_REGEX.exec(authority) ?? ["", "", authority, ""];
    return `${scheme}${percentEncodeNonAscii(userInfo)}${toAsciiDomain(host)}${percentEncodeNonAscii(port)}${percentEncodeNonAscii(rest)}`;
  } catch {
    return uri;
  }
};

const toAsciiName = (value: string, sanType?: CertSubjectAlternativeNameType): string => {
  if (sanType === CertSubjectAlternativeNameType.DNS_NAME) return toAsciiDomain(value);
  if (sanType === CertSubjectAlternativeNameType.URI) return toAsciiUri(value);
  if (sanType === CertSubjectAlternativeNameType.EMAIL) {
    const atIndex = value.lastIndexOf("@");
    return atIndex === -1
      ? value
      : `${value.slice(0, atIndex)}@${toAsciiDomain(value.slice(atIndex + 1))}`;
  }
  return value;
};

const matchesAny = (
  value: string,
  patterns?: string[],
  isUri = false,
  request: TCertRequestReferenceValues = {},
  sanType?: CertSubjectAlternativeNameType
): boolean =>
  Boolean(
    patterns?.some((pattern) => {
      if (!isRequestReference(pattern)) {
        if (sanType === CertSubjectAlternativeNameType.IP_ADDRESS) {
          return matchesIpPattern(value, pattern);
        }
        return (
          matchesNormalizedPattern(normalizeValue(value, isUri), normalizeValue(pattern, isUri)) ||
          matchesNormalizedPattern(
            normalizeValue(toAsciiName(value, sanType), isUri),
            normalizeValue(toAsciiName(pattern, sanType), isUri)
          )
        );
      }
      const resolved = request.commonName;
      const referenceType = sanType ?? (isUri ? CertSubjectAlternativeNameType.URI : undefined);
      return resolved
        ? normalizeSanValue(toAsciiName(value, referenceType), referenceType) ===
            normalizeSanValue(toAsciiName(resolved, referenceType), referenceType)
        : false;
    })
  );

const parseSequence = (value: string): string[] =>
  value
    .split(",")
    .map((component) => component.trim())
    .filter((component) => component.length > 0);

const formatSequence = (sequence: string[]): string =>
  sequence.map((component) => `DC=${component}`).join(",");

/**
 * The same values as `formatPatterns`, but one per entry. A domain component sequence contains
 * commas of its own, so comma-joining a list of them reads as one long undifferentiated run.
 */
const listPatterns = (patterns: string[]): string[] => {
  const shown = patterns.slice(0, MAX_LISTED_PATTERNS);
  const remaining = patterns.length - shown.length;
  return remaining > 0 ? [...shown, `+${remaining} more`] : shown;
};

const listSequences = (sequences: string[][]): string[] =>
  listPatterns(sequences.map(formatSequence));

/** A finding no single row can own, such as an ordered sequence or a set-level requirement. */
export type PolicyNotice = {
  /** Distinguishes notices that word the same fault identically but list different patterns. */
  key: string;
  message: string;
  /** Names what `items` are, in the policy editor's words. */
  label?: string;
  /** Rendered one per line, because an entry may contain commas of its own. */
  items?: string[];
};

const noticeKey = ({ message, label, items }: Omit<PolicyNotice, "key">): string =>
  [message, label ?? "", ...(items ?? [])].join("\u0000");

const toNotice = (notice: Omit<PolicyNotice, "key">): PolicyNotice => ({
  ...notice,
  key: noticeKey(notice)
});

const dedupeNotices = (notices: PolicyNotice[]): PolicyNotice[] => [
  ...new Map(notices.map((notice) => [notice.key, notice])).values()
];

// The API checks domain components in xn-- form, so a component also matches in that form.
const matchesComponent = (component: string, pattern: string): boolean =>
  matchesNormalizedPattern(component.toLowerCase(), pattern.toLowerCase()) ||
  matchesNormalizedPattern(
    toAsciiDomain(component).toLowerCase(),
    toAsciiDomain(pattern).toLowerCase()
  );

const matchesSequence = (request: string[], policy: string[]): boolean =>
  request.length === policy.length &&
  request.every((component, index) => matchesComponent(component, policy[index]));

const matchesAnySequence = (request: string[], policies: string[][]): boolean =>
  policies.some((policy) => matchesSequence(request, policy));

const containsSequence = (request: string[], policy: string[]): boolean => {
  if (policy.length === 0 || policy.length > request.length) return false;
  return request.some(
    (_, offset) =>
      offset + policy.length <= request.length &&
      matchesSequence(request.slice(offset, offset + policy.length), policy)
  );
};

const containsAnySequence = (request: string[], policies: string[][]): boolean =>
  policies.some((policy) => containsSequence(request, policy));

const concatValues = (first?: string[], second?: string[]): string[] | undefined =>
  first || second ? [...(first ?? []), ...(second ?? [])] : undefined;

const mergeRules = <T extends ValueRule>(existing: T | undefined, incoming: T): T =>
  existing
    ? {
        ...existing,
        allowed: concatValues(existing.allowed, incoming.allowed),
        required: concatValues(existing.required, incoming.required),
        denied: concatValues(existing.denied, incoming.denied)
      }
    : incoming;

type CertificatePolicyRules = {
  subject: Partial<Record<CertSubjectAttributeType, TSubjectRule>>;
  sans: Partial<Record<CertSubjectAlternativeNameType, SanRule>>;
  /** An absent subject/SAN policy means no constraint at all, which is different from an empty one. */
  hasSubjectPolicy: boolean;
  hasSanPolicy: boolean;
  blocksWildcards: boolean;
};

const EMPTY_POLICY_RULES: CertificatePolicyRules = {
  subject: {},
  sans: {},
  hasSubjectPolicy: false,
  hasSanPolicy: false,
  blocksWildcards: false
};

const WILDCARD_BLOCKED_ERROR = "This policy does not allow wildcard names. Enter a specific name.";

const NON_ASCII_BLOCKED_ERROR =
  "This policy allows an ASCII common name only. Enter an internationalized name in its xn-- form, such as xn--bcher-kva.example.com.";

const NON_PRINTABLE_ASCII_REGEX = /[^\x20-\x7E]/;

// Infisical converts a request's DNS SANs to their xn-- form before the policy check, but signs the
// common name as entered, so only the common name has to be ASCII.
const findWildcardError = (
  rules: CertificatePolicyRules,
  field: CertSubjectAttributeType | CertSubjectAlternativeNameType,
  value: string
) => {
  const isCommonName = field === CertSubjectAttributeType.COMMON_NAME;
  if (!rules.blocksWildcards) return undefined;
  if (!isCommonName && field !== CertSubjectAlternativeNameType.DNS_NAME) return undefined;
  if (isWildcardPattern(value)) return WILDCARD_BLOCKED_ERROR;
  if (isCommonName && NON_PRINTABLE_ASCII_REGEX.test(value.trim())) return NON_ASCII_BLOCKED_ERROR;
  return undefined;
};

export const buildPolicyRules = (policy?: TCertificatePolicy | null): CertificatePolicyRules => {
  if (!policy) return EMPTY_POLICY_RULES;

  const subject: Partial<Record<CertSubjectAttributeType, TSubjectRule>> = {};
  policy.subject?.forEach((rule) => {
    const type = rule.type as CertSubjectAttributeType;
    subject[type] = mergeRules(subject[type], rule);
  });

  const sans: Partial<Record<CertSubjectAlternativeNameType, SanRule>> = {};
  policy.sans?.forEach((rule) => {
    const type = rule.type as CertSubjectAlternativeNameType;
    sans[type] = mergeRules(sans[type], rule);
  });

  return {
    subject,
    sans,
    hasSubjectPolicy: Boolean(policy.subject),
    hasSanPolicy: Boolean(policy.sans),
    blocksWildcards: policy.allowWildcardCertificates === false
  };
};

const getSubjectAttributeHint = (rule?: TSubjectRule): string[] | undefined => {
  if (!rule) return undefined;

  const lines: string[] = [];
  // `allowed` cannot widen a rule that already carries `required`, so only one of the two is real.
  if (rule.required?.length) lines.push(labelledLine("Required", rule.required));
  else if (rule.allowed?.length) lines.push(labelledLine("Allowed", rule.allowed));
  if (rule.denied?.length) lines.push(labelledLine("Denied", rule.denied));
  return lines.length > 0 ? lines : undefined;
};

const formatComponentCounts = (lengths: number[]): string => {
  const unique = Array.from(new Set(lengths)).sort((a, b) => a - b);
  return `${unique.join(" or ")} component${unique.length === 1 && unique[0] === 1 ? "" : "s"}`;
};

/** The sequence a domain component rule accepts, preferring `required` the way the backend does. */
const acceptedSequences = (rule: TSubjectRule): string[][] | undefined => {
  const patterns = rule.required?.length ? rule.required : rule.allowed;
  return patterns?.length ? patterns.map(parseSequence) : undefined;
};

const componentMatches = (component: string, option?: string): boolean =>
  option !== undefined && matchesComponent(component, option);

/**
 * The sequences still in play at a position, given what the rows before it already hold. Once
 * "corp" is entered, a sequence starting with "zamn" can no longer apply, so offering its later
 * components would send the requester down a branch they have already left.
 *
 * A row that is empty or already wrong rules nothing out, so guidance further along survives it.
 */
const reachableSequences = (
  components: string[],
  position: number,
  sequences: string[][]
): string[][] => {
  const reachable = sequences.filter((sequence) =>
    components
      .slice(0, position)
      .every((component, index) => !component || componentMatches(component, sequence[index]))
  );
  return reachable.length > 0 ? reachable : sequences;
};

/**
 * Components that would extend a denied run at this position, either continuing one the rows before
 * it have already begun or starting a fresh one here. A denied run may sit anywhere in the chain,
 * so every offset counts, but only those with enough rows left to actually complete the run: with
 * three rows, a three-component run can only start at the first one.
 */
const deniedComponentsAt = (
  components: string[],
  position: number,
  denied: string[][]
): string[] => {
  const options = denied.flatMap((sequence) =>
    // `matched` is how much of the run the rows before this one already cover, so the run began at
    // `position - matched` and needs to reach `position - matched + sequence.length`.
    Array.from({ length: position + 1 }, (_, index) => index)
      .filter((matched) => {
        const start = position - matched;
        if (matched >= sequence.length) return false;
        if (start + sequence.length > components.length) return false;

        return sequence
          .slice(0, matched)
          .every((option, offset) => componentMatches(components[start + offset] ?? "", option));
      })
      .map((matched) => sequence[matched])
  );

  return Array.from(new Set(options));
};

/**
 * Domain components are an ordered sequence, so each row is constrained by its own position rather
 * than by the sequence as a whole.
 */
const getDomainComponentHint = (
  rule: TSubjectRule | undefined,
  position: number,
  components: string[]
): string[] | undefined => {
  if (!rule) return undefined;

  const lines: string[] = [];
  const sequences = acceptedSequences(rule);
  let allowedHere: string[] | undefined;

  if (sequences) {
    const candidates = reachableSequences(components, position, sequences);
    allowedHere = Array.from(
      new Set(candidates.filter((sequence) => position < sequence.length).map((s) => s[position]))
    );

    if (allowedHere.length === 0) {
      return [
        `The sequence takes ${formatComponentCounts(candidates.map((s) => s.length))}, so this row is past its end`
      ];
    }

    // A bare "*" accepts anything at this position, so there is nothing to tell the requester.
    if (!allowedHere.includes("*")) {
      lines.push(labelledLine(rule.required?.length ? "Required" : "Allowed", allowedHere));
    }
  }

  // Warning about a denied component the allowed set would never let through here is pure noise.
  // Two patterns cannot be tested for overlap, so a wildcard is assumed to be reachable.
  const isReachableHere = (component: string) =>
    !allowedHere ||
    isWildcardPattern(component) ||
    allowedHere.some((option) => componentMatches(component, option));

  const denied = deniedComponentsAt(
    components,
    position,
    (rule.denied ?? []).map(parseSequence)
  ).filter(isReachableHere);
  if (denied.length > 0) lines.push(labelledLine("Denied", denied));

  return lines.length > 0 ? lines : undefined;
};

const TTL_PATTERN = /^(\d+)([dmyh])$/;

// Mirrors parseTTL in backend/src/services/certificate-policy/certificate-policy-service.ts.
const parseTtlToMs = (ttl: string): number | undefined => {
  const match = TTL_PATTERN.exec(ttl.trim());
  if (!match) return undefined;

  const value = Number(match[1]);
  const hour = 60 * 60 * 1000;
  const day = 24 * hour;
  switch (match[2]) {
    case "h":
      return value * hour;
    case "d":
      return value * day;
    case "m":
      return value * 30 * day;
    case "y":
      return value * 365 * day;
    default:
      return undefined;
  }
};

const TTL_UNIT_NAMES: Record<string, string> = {
  h: "hour",
  d: "day",
  m: "month",
  y: "year"
};

/** "365y" is the input format; a requester reading a limit wants "365 years". */
const formatTtl = (ttl: string): string => {
  const match = TTL_PATTERN.exec(ttl.trim());
  if (!match) return ttl;

  const value = Number(match[1]);
  return `${value} ${TTL_UNIT_NAMES[match[2]]}${value === 1 ? "" : "s"}`;
};

export const getValidityHint = (maxTtl?: string): string[] | undefined =>
  maxTtl ? [`Maximum: ${formatTtl(maxTtl)}`] : undefined;

export const validateTtlAgainstPolicy = (ttl: string, maxTtl?: string): string | undefined => {
  const trimmed = ttl?.trim() ?? "";
  // An empty value is the schema's business, not the policy's.
  if (!trimmed) return undefined;

  // The backend throws on an unparseable TTL, so catching the format here keeps that off the wire.
  const requested = parseTtlToMs(trimmed);
  if (requested === undefined) return "Enter a duration such as 30d, 12h, 6m, or 1y";

  if (!maxTtl) return undefined;

  const max = parseTtlToMs(maxTtl);
  if (max === undefined || requested <= max) return undefined;
  return `Exceeds the maximum validity of ${formatTtl(maxTtl)} allowed by this policy`;
};

const getSanHint = (rule?: SanRule): string[] | undefined => {
  if (!rule) return undefined;

  // Unlike a subject attribute, a required SAN pattern does not narrow what any one row may hold:
  // it demands that some SAN of this type match it, and `allowed` still widens the set.
  const lines: string[] = [];
  if (rule.required?.length) lines.push(labelledLine("Required", rule.required));
  if (rule.allowed?.length) lines.push(labelledLine("Allowed", rule.allowed));
  if (rule.denied?.length) lines.push(labelledLine("Denied", rule.denied));
  return lines.length > 0 ? lines : undefined;
};

const validateSubjectAttributeValue = (
  type: CertSubjectAttributeType,
  value: string,
  rule: TSubjectRule | undefined,
  hasSubjectPolicy: boolean
): string | undefined => {
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const label = SUBJECT_ATTRIBUTE_LABELS[type];
  // A subject policy that carries no rule for this type permits nothing of that type.
  if (!rule) return hasSubjectPolicy ? `${label} is not allowed by this policy` : undefined;

  // Domain components are validated as one ordered sequence, not row by row.
  if (type === CertSubjectAttributeType.DOMAIN_COMPONENT) return undefined;
  if (matchesAny(trimmed, rule.denied)) {
    return `${label} "${trimmed}" is denied by this policy`;
  }
  if (rule.required?.length && !matchesAny(trimmed, rule.required)) {
    return `${label} ${patternClause("must match", "one of", rule.required)}`;
  }
  if (!rule.required?.length && rule.allowed?.length && !matchesAny(trimmed, rule.allowed)) {
    return `${label} ${patternClause("must match", "one of", rule.allowed)}`;
  }
  return undefined;
};

const validateSanValue = (
  type: CertSubjectAlternativeNameType,
  value: string,
  rule: SanRule | undefined,
  hasSanPolicy: boolean,
  request: TCertRequestReferenceValues
): string | undefined => {
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const isUri = type === CertSubjectAlternativeNameType.URI;
  const label = `${formatSANType(type)} SAN`;
  if (!rule) return hasSanPolicy ? `${label} is not allowed by this policy` : undefined;
  if (matchesAny(trimmed, rule.denied, isUri, request, type)) {
    return `${label} "${trimmed}" is denied by this policy`;
  }
  if (matchesAny(trimmed, rule.required, isUri, request, type)) return undefined;
  if (rule.allowed?.length && !matchesAny(trimmed, rule.allowed, isUri, request, type)) {
    const accepted = [...(rule.required ?? []), ...rule.allowed];
    return `${label} ${patternClause("must match", "one of", accepted)}`;
  }
  return undefined;
};

const DOMAIN_COMPONENT_ORDER_NOTE =
  "Rows are order-sensitive, so they must follow the policy's order.";

const DOMAIN_COMPONENT_REVERSAL_NOTE =
  "The same components in the opposite order would match, so check the row order.";

const isReversalOf = (request: string[], candidates: string[][]): boolean =>
  request.length > 1 && matchesAnySequence([...request].reverse(), candidates);

/**
 * The sequences a rule accepts that are as long as the request. Only these can say anything about
 * an individual row, since a position means nothing across sequences of a different length.
 */
const comparableSequences = (components: string[], rule?: TSubjectRule): string[][] => {
  const sequences = rule && acceptedSequences(rule);
  return (sequences ?? []).filter((sequence) => sequence.length === components.length);
};

/**
 * Per-row domain component errors, so a wrong component is marked where it was typed rather than
 * only in a summary underneath. Empty rows are left to the schema's own required-value error.
 */
const validateDomainComponentRows = (
  components: string[],
  rule?: TSubjectRule
): (string | undefined)[] => {
  const candidates = comparableSequences(components, rule);
  if (candidates.length === 0) return [];

  const label = SUBJECT_ATTRIBUTE_LABELS[CertSubjectAttributeType.DOMAIN_COMPONENT];

  return components.map((component, position) => {
    if (!component) return undefined;

    const reachable = reachableSequences(components, position, candidates);
    const options = Array.from(new Set(reachable.map((sequence) => sequence[position])));
    const isAccepted = options.some((option) => componentMatches(component, option));

    return isAccepted ? undefined : `${label} ${patternClause("must match", "one of", options)}`;
  });
};

/** Domain component faults no single row can own: the wrong count, a denied run, a reversed order. */
const validateDomainComponents = (
  components: string[],
  rule: TSubjectRule | undefined,
  isReportedPerRow: boolean
): PolicyNotice[] => {
  if (!rule || components.length === 0) return [];

  const notices: PolicyNotice[] = [];
  const allowed = (rule.allowed ?? []).map(parseSequence);
  const required = (rule.required ?? []).map(parseSequence);
  const denied = (rule.denied ?? []).map(parseSequence);
  const formatted = formatSequence(components);

  const isDenied = containsAnySequence(components, denied);
  if (isDenied) {
    notices.push(
      toNotice({
        message: `Domain components "${formatted}" are denied by this policy.`,
        label: "Denied",
        items: listSequences(denied)
      })
    );
  }

  const describeMismatch = (candidates: string[][], label: string) => {
    if (candidates.length === 0 || matchesAnySequence(components, candidates)) return;

    const items = listSequences(candidates);
    const lengths = candidates.map((sequence) => sequence.length);
    if (!lengths.includes(components.length)) {
      // A count mismatch is the most common way a sequence fails, and naming it beats "do not match".
      notices.push(
        toNotice({
          message: `Domain components must form a sequence of ${formatComponentCounts(lengths)}, but this request has ${components.length}.`,
          label,
          items
        })
      );
    } else if (!isReportedPerRow) {
      // Otherwise the rows carry the fault themselves, on the exact component that is wrong.
      notices.push(
        toNotice({
          message: `Domain components "${formatted}" do not match. ${DOMAIN_COMPONENT_ORDER_NOTE}`,
          label,
          items
        })
      );
    }

    if (isReversalOf(components, candidates)) {
      notices.push(toNotice({ message: DOMAIN_COMPONENT_REVERSAL_NOTE }));
    }
  };

  const satisfiesRequired = required.length > 0 && matchesAnySequence(components, required);
  describeMismatch(required, "Required");
  if (!isDenied && !satisfiesRequired) describeMismatch(allowed, "Allowed");

  // The required and allowed branches can word the same fault identically, and both can add the
  // reversal note. Saying it twice is never useful.
  return dedupeNotices(notices);
};

/** A single literal pattern can be filled in for the user; wildcards cannot. */
const literalSuggestion = (patterns: string[]): string =>
  patterns.length === 1 && !isWildcardPattern(patterns[0]) ? patterns[0] : "";

/**
 * One row per component of the required sequence, prefilled only where the value is knowable. A
 * wildcard fixes the position but not the value, so it still earns a row: a policy requiring
 * "*,*,*" needs three domain components even though none of them can be filled in.
 */
const requiredSequenceRows = (rule: TSubjectRule): string[] => {
  const sequences = (rule.required ?? []).map(parseSequence);
  if (sequences.length === 0) return [""];

  // Sequences of differing length leave the row count unknowable, so fall back to a single row.
  const lengths = new Set(sequences.map((sequence) => sequence.length));
  if (lengths.size !== 1) return [""];

  return Array.from({ length: sequences[0].length }, (_, position) => {
    const options = Array.from(new Set(sequences.map((sequence) => sequence[position])));
    // A position is fillable only when every sequence agrees on one literal value for it.
    return options.length === 1 && !isWildcardPattern(options[0]) ? options[0] : "";
  });
};

/**
 * Seeds the rows the policy demands so the requirement is visible as a field the moment a profile
 * is chosen, rather than as a banner the requester has to act on. Literal patterns are filled in;
 * wildcard ones leave a blank row for the requester.
 */
export const withRequiredRows = (
  rules: CertificatePolicyRules,
  subjectAttributes: SubjectAttribute[],
  subjectAltNames: SubjectAltName[],
  profileReferenceSans: SubjectAltName[] = []
): { subjectAttributes: SubjectAttribute[]; subjectAltNames: SubjectAltName[] } => {
  const subject = subjectAttributes.map((attr) => ({ ...attr }));

  Object.entries(rules.subject).forEach(([rawType, rule]) => {
    const type = rawType as CertSubjectAttributeType;
    if (!rule?.required?.length) return;

    if (type === CertSubjectAttributeType.DOMAIN_COMPONENT) {
      if (subject.some((attr) => attr.type === type)) return;
      requiredSequenceRows(rule).forEach((value) => subject.push({ type, value }));
      return;
    }

    const suggestion = literalSuggestion(rule.required);
    const existing = subject.find((attr) => attr.type === type);
    if (!existing) {
      subject.push({ type, value: suggestion });
    } else if (!existing.value && suggestion) {
      existing.value = suggestion;
    }
  });

  const sans = subjectAltNames.map((san) => ({ ...san }));

  Object.entries(rules.sans).forEach(([rawType, rule]) => {
    const type = rawType as CertSubjectAlternativeNameType;
    if (!rule?.required?.length) return;

    const isUri = type === CertSubjectAlternativeNameType.URI;
    let unclaimedBlankRows = sans.filter((san) => san.type === type && !san.value.trim()).length;

    rule.required.forEach((pattern) => {
      const isLeftToProfile =
        isWildcardPattern(pattern) && profileReferenceSans.some((san) => san.type === type);
      if (isRequestReference(pattern) || isLeftToProfile) return;
      const isSatisfied = sans.some(
        (san) =>
          san.type === type &&
          san.value.trim() &&
          matchesAny(san.value.trim(), [pattern], isUri, {}, type)
      );
      if (isSatisfied) return;

      if (!isWildcardPattern(pattern)) {
        sans.push({ type, value: pattern });
      } else if (unclaimedBlankRows > 0) {
        unclaimedBlankRows -= 1;
      } else {
        sans.push({ type, value: "" });
      }
    });
  });

  return { subjectAttributes: subject, subjectAltNames: sans };
};

/** What the policy has to say about one subject attribute or SAN row. */
export type PolicyRowGuidance = {
  /** The constraint in the policy editor's own words, one line per clause. */
  hint?: string[];
  /** How this row's current value breaks the policy. */
  error?: string;
  /** Seeded to satisfy a `required` rule: neither removable nor retypeable. */
  isLocked: boolean;
};

export type PolicySectionGuidance = {
  rows: PolicyRowGuidance[];
  notices: PolicyNotice[];
  /** Whether this section holds something the request cannot be submitted with. */
  isBlocking: boolean;
};

export type SubjectPolicyGuidance = {
  subject: PolicySectionGuidance;
  sans: PolicySectionGuidance;
};

export type TCustomExtensionPolicyRule = {
  oid: string;
  allowed?: string[];
  required?: string[];
  denied?: string[];
};

export type TCustomExtensionDeclaration = {
  oid: string;
  label?: string | null;
  value?: string | null;
};

export type CustomExtensionsGuidance = {
  errorsByOid: Record<string, string>;
  isBlocking: boolean;
};

// Mirrors findApplicationPoliciesRuleError in backend/src/services/certificate-common/certificate-extension-fns.ts:
// order means nothing in the list, so each OID is checked on its own.
// Mirrors findMultiOidEntriesError in backend/src/services/certificate-common/certificate-extension-fns.ts: a rule
// saved before the per-OID check can hold an entry with several OIDs, which only an edit to the policy fixes.
const findMultiOidEntriesError = (rule: TCustomExtensionPolicyRule) => {
  const multiOidEntries = [
    ...(rule.denied ?? []),
    ...(rule.required ?? []),
    ...(rule.allowed ?? [])
  ].filter((pattern) => pattern.includes(","));
  return multiOidEntries.length
    ? `This policy's rule lists ${multiOidEntries.join(" and ")}, but each entry must be a single OID. The policy needs editing so each entry is one OID.`
    : null;
};

const findApplicationPoliciesRuleError = (value: string, rule: TCustomExtensionPolicyRule) => {
  const multiOidEntriesError = findMultiOidEntriesError(rule);
  if (multiOidEntriesError) return multiOidEntriesError;

  const listed = value.split(",");
  const matchesAnyOid = (item: string, patterns: string[]) =>
    patterns.some((pattern) => matchesNormalizedPattern(item, pattern));
  const required = rule.required ?? [];
  const accepted = [...required, ...(rule.allowed ?? [])];

  const deniedOids = listed.filter((item) => matchesAnyOid(item, rule.denied ?? []));
  if (deniedOids.length)
    return `The list includes OIDs this policy denies: ${deniedOids.join(", ")}`;

  const missing = required.filter(
    (pattern) => !listed.some((item) => matchesNormalizedPattern(item, pattern))
  );
  if (missing.length) return `The list must include: ${missing.join(", ")}`;

  const notAllowed = accepted.length ? listed.filter((item) => !matchesAnyOid(item, accepted)) : [];
  if (notAllowed.length)
    return `The list includes OIDs this policy does not allow: ${notAllowed.join(", ")}`;

  return null;
};

export const evaluateCustomExtensions = ({
  declarations,
  rows,
  rules
}: {
  declarations: TCustomExtensionDeclaration[];
  rows: { oid: string; value: string }[];
  rules?: TCustomExtensionPolicyRule[] | null;
}): CustomExtensionsGuidance => {
  const errorsByOid: Record<string, string> = {};
  const declarationByOid = new Map(
    declarations.map((declaration) => [declaration.oid, declaration])
  );
  const valueByOid = new Map(
    rows.filter((row) => row.oid.trim()).map((row) => [row.oid, row.value])
  );
  const isUnrestricted = rules === undefined || rules === null;

  const requiredOids = (rules ?? [])
    .filter((rule) => rule.required?.length)
    .map((rule) => rule.oid);

  const oids = [...new Set([...declarationByOid.keys(), ...valueByOid.keys(), ...requiredOids])];

  oids.forEach((oid) => {
    const declaration = declarationByOid.get(oid);
    const rule = rules?.find((entry) => entry.oid === oid);
    const value = (valueByOid.get(oid) ?? declaration?.value ?? "").trim();

    if (!isUnrestricted && !rule) {
      errorsByOid[oid] = "This extension is not allowed by this policy";
      return;
    }

    if (!value) {
      if (rule?.required?.length) {
        errorsByOid[oid] =
          (oid === MS_APPLICATION_POLICIES_OID && findMultiOidEntriesError(rule)) ||
          "A value is required by this policy";
      }
      return;
    }

    const malformed = validateCustomExtensionValue(oid, value);
    if (malformed) {
      errorsByOid[oid] = malformed;
      return;
    }

    if (!rule) return;

    if (oid === MS_APPLICATION_POLICIES_OID) {
      const error = findApplicationPoliciesRuleError(value, rule);
      if (error) errorsByOid[oid] = error;
      return;
    }

    const matchesAnyExtensionPattern = (patterns: string[]) =>
      patterns.some((pattern) => matchesNormalizedPattern(value, pattern));

    if (matchesAnyExtensionPattern(rule.denied ?? [])) {
      errorsByOid[oid] = "This value is denied by this policy";
      return;
    }

    const required = rule.required ?? [];
    const satisfiesRequired = required.length > 0 && matchesAnyExtensionPattern(required);
    if (required.length > 0 && !satisfiesRequired) {
      errorsByOid[oid] = `Value must match one of: ${required.join(", ")}`;
      return;
    }

    const allowed = rule.allowed ?? [];
    if (!satisfiesRequired && allowed.length > 0 && !matchesAnyExtensionPattern(allowed)) {
      errorsByOid[oid] = `Value must match one of: ${allowed.join(", ")}`;
    }
  });

  return { errorsByOid, isBlocking: Object.keys(errorsByOid).length > 0 };
};

export const evaluateSubjectStep = ({
  rules,
  subjectAttributes,
  subjectAltNames,
  isSubjectSectionShown,
  isSanSectionShown
}: {
  rules: CertificatePolicyRules;
  subjectAttributes: SubjectAttribute[];
  subjectAltNames: SubjectAltName[];
  isSubjectSectionShown: boolean;
  isSanSectionShown: boolean;
}): SubjectPolicyGuidance => {
  const request: TCertRequestReferenceValues = {
    commonName: subjectAttributes
      .find((attr) => attr.type === CertSubjectAttributeType.COMMON_NAME)
      ?.value.trim()
  };
  const domainComponentRule = rules.subject[CertSubjectAttributeType.DOMAIN_COMPONENT];

  // Domain components are one ordered sequence spread across rows, so they are judged in row order
  // rather than individually like every other attribute type.
  const domainComponentValues = subjectAttributes
    .filter((attr) => attr.type === CertSubjectAttributeType.DOMAIN_COMPONENT)
    .map((attr) => attr.value.trim());
  const domainComponentErrors = validateDomainComponentRows(
    domainComponentValues,
    domainComponentRule
  );

  let domainComponentPosition = 0;
  let lockableDomainComponents = domainComponentRule?.required?.length
    ? requiredSequenceRows(domainComponentRule).length
    : 0;

  const subjectRows: PolicyRowGuidance[] = subjectAttributes.map((attr) => {
    const rule = rules.subject[attr.type];

    if (attr.type !== CertSubjectAttributeType.DOMAIN_COMPONENT) {
      return {
        hint: getSubjectAttributeHint(rule),
        error:
          validateSubjectAttributeValue(attr.type, attr.value, rule, rules.hasSubjectPolicy) ??
          findWildcardError(rules, attr.type, attr.value),
        isLocked: Boolean(rule?.required?.length)
      };
    }

    const position = domainComponentPosition;
    domainComponentPosition += 1;

    // A required sequence has a fixed length, so removing any row within it breaks the request.
    // Rows beyond that length are the requester's own and stay removable.
    const isLocked = lockableDomainComponents > 0;
    if (isLocked) lockableDomainComponents -= 1;

    return {
      hint: getDomainComponentHint(domainComponentRule, position, domainComponentValues),
      error: domainComponentErrors[position],
      isLocked
    };
  });

  const subjectNotices = validateDomainComponents(
    domainComponentValues.filter(Boolean),
    domainComponentRule,
    domainComponentErrors.some(Boolean)
  );

  // A required attribute normally has a seeded row, and an empty or wrong value on that row reports
  // itself. This only speaks up when the row is missing entirely.
  if (isSubjectSectionShown) {
    Object.entries(rules.subject).forEach(([rawType, rule]) => {
      const type = rawType as CertSubjectAttributeType;
      if (!rule?.required?.length) return;
      if (subjectAttributes.some((attr) => attr.type === type)) return;

      const label = SUBJECT_ATTRIBUTE_LABELS[type];
      if (type === CertSubjectAttributeType.DOMAIN_COMPONENT) {
        const sequences = rule.required.map(parseSequence);
        subjectNotices.push(
          toNotice({
            message: `${label} rows are required.`,
            label: "Required",
            items: listSequences(sequences)
          })
        );
        return;
      }

      subjectNotices.push(
        toNotice({
          message: `${label} is required and ${patternClause("must match", "one of", rule.required)}`
        })
      );
    });
  }

  // A SAN row is fixed when it is the one holding a required pattern up: either it satisfies the
  // pattern or it is the blank row standing in for it. Claiming rows the same way withRequiredRows
  // seeds them keeps the lock on the row that matters, wherever it sits in the list.
  const lockedSanRows = new Set<number>();
  Object.entries(rules.sans).forEach(([rawType, rule]) => {
    const type = rawType as CertSubjectAlternativeNameType;
    if (!rule?.required?.length) return;

    const isUri = type === CertSubjectAlternativeNameType.URI;
    const claim = (predicate: (san: SubjectAltName) => boolean) => {
      const index = subjectAltNames.findIndex(
        (san, position) => !lockedSanRows.has(position) && san.type === type && predicate(san)
      );
      if (index >= 0) lockedSanRows.add(index);
      return index >= 0;
    };

    rule.required.forEach((pattern) => {
      if (isRequestReference(pattern)) return;
      const isSatisfiedBy = (san: SubjectAltName) =>
        Boolean(san.value.trim()) && matchesAny(san.value.trim(), [pattern], isUri, {}, type);
      if (!claim(isSatisfiedBy)) claim((san) => !san.value.trim());
    });
  });

  const sanRows: PolicyRowGuidance[] = subjectAltNames.map((san, index) => {
    const rule = rules.sans[san.type];

    return {
      hint: getSanHint(rule),
      error:
        validateSanValue(san.type, san.value, rule, rules.hasSanPolicy, request) ??
        findWildcardError(rules, san.type, san.value),
      isLocked: lockedSanRows.has(index)
    };
  });

  // A required SAN pattern is set-level: the backend only asks that some SAN of that type match it,
  // so it cannot be reported on any one row.
  const sanNotices: PolicyNotice[] = [];
  if (isSanSectionShown) {
    Object.entries(rules.sans).forEach(([rawType, rule]) => {
      const type = rawType as CertSubjectAlternativeNameType;
      if (!rule?.required?.length) return;

      const isUri = type === CertSubjectAlternativeNameType.URI;
      const rows = subjectAltNames.filter((san) => san.type === type);
      const presentValues = rows.map((san) => san.value.trim()).filter(Boolean);
      // A blank row of the right type is a requirement the requester is still filling in, and the
      // empty-value error on that row already blocks. Only speak up once no blank row is left.
      let unclaimedBlankRows = rows.length - presentValues.length;

      rule.required.forEach((pattern) => {
        if (presentValues.some((value) => matchesAny(value, [pattern], isUri, request, type)))
          return;
        if (unclaimedBlankRows > 0) {
          unclaimedBlankRows -= 1;
          return;
        }
        const sanLabel = withIndefiniteArticle(`${formatSANType(type)} SAN`);
        let message = `A ${formatSANType(type)} SAN matching ${pattern} is required`;
        if (isRequestReference(pattern)) {
          const { commonName } = request;
          message = commonName
            ? `The common name '${commonName}' is required as ${sanLabel}`
            : `This policy requires ${sanLabel} equal to the common name. Enter a common name.`;
        }
        sanNotices.push(toNotice({ message }));
      });
    });
  }

  // Only findings on a rendered section can block, otherwise there is nowhere to go and fix them.
  const toSection = (
    rows: PolicyRowGuidance[],
    notices: PolicyNotice[],
    isShown: boolean
  ): PolicySectionGuidance => ({
    rows,
    notices,
    isBlocking: isShown && (rows.some((row) => row.error) || notices.length > 0)
  });

  return {
    subject: toSection(subjectRows, dedupeNotices(subjectNotices), isSubjectSectionShown),
    sans: toSection(sanRows, dedupeNotices(sanNotices), isSanSectionShown)
  };
};
