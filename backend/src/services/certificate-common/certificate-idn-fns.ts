import { isIPv6 } from "node:net";
import { domainToASCII, domainToUnicode } from "node:url";

import RE2 from "re2";
import { z } from "zod";

import { BadRequestError } from "@app/lib/errors";

import type { TAltNameEntry } from "./certificate-constants";
import {
  buildAltNamesSchema,
  CertSubjectAlternativeNameType,
  domainComponentsSchema,
  subjectAlternativeNameSchema
} from "./certificate-constants";

const NON_ASCII_REGEX = new RE2(/[\u0080-\u{10FFFF}]/u);
const NON_ASCII_RUN_REGEX = new RE2(/[\u0080-\u{10FFFF}]+/gu);
const URI_AUTHORITY_REGEX = new RE2(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#]*)([\s\S]*)$/);
const URI_HOST_REGEX = new RE2(/^((?:[^@]*@)?)(\[[^\]]*\]|[^:]*)([\s\S]*)$/);
// domainToASCII parses its input as a URL host, so it drops anything after / ? # or \, strips tabs and
// newlines and decodes %XX. A domain holding any ASCII character outside these would come back changed.
const NON_DOMAIN_ASCII_REGEX = new RE2(/[^a-zA-Z0-9.*_\-\u0080-\u{10FFFF}]/u);
const PUNYCODE_LABEL_REGEX = new RE2(/(^|\.)xn--/i);

export const hasNonAscii = (value: string) => NON_ASCII_REGEX.test(value);

// DNS, email and URI SANs and DC are IA5String, which keeps only the low byte of each character
// ("Ī" is written as "*"). RFC 5280 requires internationalized domain names as A-labels (punycode).
export const IA5_SAN_TYPES = new Set<CertSubjectAlternativeNameType>([
  CertSubjectAlternativeNameType.DNS_NAME,
  CertSubjectAlternativeNameType.EMAIL,
  CertSubjectAlternativeNameType.URI
]);

const invalidDomainError = (value: string) =>
  new BadRequestError({
    message: `'${value}' isn't a valid internationalized domain name, so it can't be written in punycode (xn--). Correct the name or supply it in punycode.`
  });

// domainToASCII reads a host whose last label is numeric as an IPv4 address ("１２３" becomes
// "0.0.0.123"), so the domain is converted with an ASCII label after it, which is then removed.
const IPV4_GUARD_LABEL = ".a";

/** Punycode for a domain holding non-ASCII characters; an ASCII domain is returned as given. */
const toAsciiDomain = (domain: string): string => {
  if (!hasNonAscii(domain)) return domain;
  const ascii = NON_DOMAIN_ASCII_REGEX.test(domain) ? "" : domainToASCII(`${domain}${IPV4_GUARD_LABEL}`);
  if (!ascii.endsWith(IPV4_GUARD_LABEL) || ascii.length === IPV4_GUARD_LABEL.length) {
    throw invalidDomainError(domain);
  }
  return ascii.slice(0, -IPV4_GUARD_LABEL.length);
};

const toAsciiEmail = (email: string): string => {
  if (!hasNonAscii(email)) return email;
  const atIndex = email.lastIndexOf("@");
  const localPart = atIndex === -1 ? email : email.slice(0, atIndex);
  if (atIndex === -1 || hasNonAscii(localPart)) {
    throw new BadRequestError({
      message: `The email SAN '${email}' needs an ASCII username before the @. Certificates can't carry non-ASCII email usernames.`
    });
  }
  return `${localPart}@${toAsciiDomain(email.slice(atIndex + 1))}`;
};

const percentEncodeNonAscii = (uri: string, part: string) => {
  try {
    return part.replace(NON_ASCII_RUN_REGEX, (run) => encodeURIComponent(run));
  } catch {
    throw new BadRequestError({ message: `The URI SAN '${uri}' contains characters that aren't valid Unicode.` });
  }
};

// Converts an IRI to a URI: the host to punycode and every other non-ASCII character percent-encoded
// as UTF-8 (RFC 3987).
const toAsciiUri = (uri: string, toAsciiHost = toAsciiDomain): string => {
  if (!hasNonAscii(uri)) return uri;
  const authorityMatch = URI_AUTHORITY_REGEX.exec(uri);
  if (!authorityMatch) return percentEncodeNonAscii(uri, uri);
  const [, scheme, authority, rest] = authorityMatch;
  const [, userInfo, host, port] = URI_HOST_REGEX.exec(authority) ?? ["", "", authority, ""];
  return `${scheme}${percentEncodeNonAscii(uri, userInfo)}${toAsciiHost(host)}${percentEncodeNonAscii(uri, port)}${percentEncodeNonAscii(uri, rest)}`;
};

const ZERO_PADDED_IPV4_REGEX = new RE2(/^\d{1,3}(\.\d{1,3}){3}$/);

/**
 * The standard spelling of an IP address, or undefined when the value isn't one. The SAN encoder signs
 * malformed or unusual spellings as some other address (`2001:db8::99zz` and `2001:db8::99.0.0.1` both as
 * `2001:db8::99`), while CAs that receive the text read them differently, so requests carry this spelling
 * instead. Zero-padded IPv4 octets are read as decimal, as the encoder does.
 */
export const toStandardIpAddress = (value: string): string | undefined => {
  if (ZERO_PADDED_IPV4_REGEX.test(value)) {
    const octets = value.split(".").map(Number);
    return octets.every((octet) => octet <= 255) ? octets.join(".") : undefined;
  }
  if (!isIPv6(value)) return undefined;
  try {
    return new URL(`http://[${value}]`).hostname.slice(1, -1);
  } catch {
    // A zone ID (`fe80::1%eth0`) is valid IPv6 text but has no place in a certificate.
    return undefined;
  }
};

const toStandardIpSan = (value: string): string => {
  const standard = toStandardIpAddress(value);
  if (standard === undefined) {
    throw new BadRequestError({ message: `The IP address SAN '${value}' isn't a valid IPv4 or IPv6 address.` });
  }
  return standard;
};

const asciiFormOf = (convert: () => string): string | undefined => {
  try {
    return convert();
  } catch {
    return undefined;
  }
};

/**
 * The form Infisical writes a SAN in: internationalized names converted to ASCII, IP addresses in their
 * standard spelling, everything else as given.
 */
const toAsciiSanValue = (type: CertSubjectAlternativeNameType, value: string): string => {
  switch (type) {
    case CertSubjectAlternativeNameType.DNS_NAME:
      return toAsciiDomain(value);
    case CertSubjectAlternativeNameType.EMAIL:
      return toAsciiEmail(value);
    case CertSubjectAlternativeNameType.URI:
      return toAsciiUri(value);
    case CertSubjectAlternativeNameType.IP_ADDRESS:
      return toStandardIpSan(value);
    default:
      return value;
  }
};

// Punycode is longer than the name it encodes, so converted names are held to the request limits again.
const assertConvertedNamesFit = <T>(schema: z.ZodType<unknown>, original: T[], converted: T[]) => {
  if (converted.every((value, index) => value === original[index])) return;
  const result = schema.safeParse(converted);
  if (!result.success) {
    throw new BadRequestError({
      message: `${result.error.issues[0].message} once internationalized domain names are written in punycode (xn--).`
    });
  }
};

/**
 * The request body's SANs in the form they will be signed in, so the policy checks, the request row
 * stores and the CA receives the same value.
 */
export const toAsciiSans = <T extends TAltNameEntry>(sans: T[]): T[] => {
  const converted = sans.map((san) => {
    const value = toAsciiSanValue(san.type, san.value);
    return value === san.value ? san : { ...san, value };
  });
  assertConvertedNamesFit(buildAltNamesSchema(subjectAlternativeNameSchema), sans, converted);
  return converted;
};

export const toAsciiDomainComponents = (domainComponents: string[]): string[] => {
  const converted = domainComponents.map(toAsciiDomain);
  assertConvertedNamesFit(domainComponentsSchema, domainComponents, converted);
  return converted;
};

/** A request after profile defaults: the profile stores its default domain components as entered. */
export const withAsciiDomainComponents = <T extends { domainComponents?: string[] | null }>(request: T): T =>
  request.domainComponents
    ? { ...request, domainComponents: toAsciiDomainComponents(request.domainComponents) }
    : request;

/** toAsciiSans and toAsciiDomainComponents for a request body's name fields. */
export const toAsciiNameFields = <T extends { altNames?: TAltNameEntry[] | null; domainComponents?: string[] | null }>(
  fields: T
): T => ({
  ...fields,
  ...(fields.altNames && { altNames: toAsciiSans(fields.altNames) }),
  ...(fields.domainComponents && { domainComponents: toAsciiDomainComponents(fields.domainComponents) })
});

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

// A CSR's IA5 strings are decoded one byte per character, but tools such as openssl write UTF-8
// there, so a name is read back as UTF-8 when its bytes are valid UTF-8.
const readIa5AsUtf8 = (value: string): string => {
  if ([...value].some((char) => char.charCodeAt(0) > 0xff)) return value;
  try {
    return UTF8_DECODER.decode(Buffer.from(value, "latin1"));
  } catch {
    return value;
  }
};

/**
 * A caller's CSR is signed as it is, so Infisical can't convert its names. Refuses one holding
 * non-ASCII in a DNS, email or URI SAN or a domain component, naming the form to use instead.
 */
export const assertCsrNamesAreAscii = ({
  subjectAlternativeNames,
  domainComponents
}: {
  subjectAlternativeNames: TAltNameEntry[];
  domainComponents: string[];
}) => {
  const nonAsciiNames = [
    ...subjectAlternativeNames
      .filter((san) => IA5_SAN_TYPES.has(san.type) && hasNonAscii(san.value))
      .map((san) => {
        const value = readIa5AsUtf8(san.value);
        return { value, convert: () => toAsciiSanValue(san.type, value) };
      }),
    ...domainComponents.filter(hasNonAscii).map((dc) => {
      const value = readIa5AsUtf8(dc);
      return { value, convert: () => toAsciiDomain(value) };
    })
  ];
  if (nonAsciiNames.length === 0) return;

  // A SAN is listed under its encoded type and its inferred type, so one name is described once,
  // with the suggestion from whichever type can convert it.
  const suggestions = new Map<string, string | undefined>();
  nonAsciiNames.forEach(({ value, convert }) => {
    if (!suggestions.get(value)) suggestions.set(value, asciiFormOf(convert));
  });
  const described = [...suggestions].map(([value, ascii]) => (ascii ? `'${value}' (use '${ascii}')` : `'${value}'`));
  throw new BadRequestError({
    message: `The certificate signing request has names with non-ASCII characters: ${described.join(", ")}. Generate the request again with domain names in punycode (xn--) and email usernames in ASCII.`
  });
};

/**
 * Refuses a stored name that was never converted, such as one on a request queued before names were
 * written in punycode, so it isn't signed with only the low byte of each character.
 */
const nonAsciiNameError = (label: string, value: string, convert: () => string) => {
  const ascii = asciiFormOf(convert);
  return new BadRequestError({
    message: ascii
      ? `${label} '${value}' has non-ASCII characters, which a certificate can't carry. Issue the certificate again with it in punycode: '${ascii}'.`
      : `${label} '${value}' has non-ASCII characters, which a certificate can't carry. Issue the certificate again with domain names in punycode (xn--) and email usernames in ASCII.`
  });
};

export const nonAsciiSanError = (type: CertSubjectAlternativeNameType, value: string) =>
  nonAsciiNameError("The SAN", value, () => toAsciiSanValue(type, value));

export const nonAsciiDomainComponentError = (value: string) =>
  nonAsciiNameError("The domain component", value, () => toAsciiDomain(value));

const withEmailDomain = (email: string, convert: (domain: string) => string) => {
  const atIndex = email.lastIndexOf("@");
  return atIndex === -1 ? email : `${email.slice(0, atIndex)}@${convert(email.slice(atIndex + 1))}`;
};

// A domain pattern spelled the way requests are converted (UTS46): "。" and "．" become ".", accents are
// composed and full-width characters folded. A label holding a wildcard keeps its Unicode spelling, so
// without this it would never line up with a converted name. Returned as written when it can't be mapped.
const toMappedDomainPattern = (domainPattern: string): string => {
  if (!hasNonAscii(domainPattern) || NON_DOMAIN_ASCII_REGEX.test(domainPattern)) return domainPattern;
  const mapped = domainToUnicode(domainToASCII(`${domainPattern}${IPV4_GUARD_LABEL}`));
  if (!mapped.endsWith(IPV4_GUARD_LABEL) || mapped.length === IPV4_GUARD_LABEL.length) return domainPattern;
  return mapped.slice(0, -IPV4_GUARD_LABEL.length);
};

/** A domain pattern with its Unicode labels in punycode; a label holding a wildcard or that can't be converted stays in Unicode. */
const toAsciiDomainPattern = (domainPattern: string) =>
  toMappedDomainPattern(domainPattern)
    .split(".")
    .map((label) => {
      // Punycode encodes a wildcard as a character of the label, which would change what it matches.
      if (label.includes("*")) return label;
      try {
        return toAsciiDomain(label);
      } catch {
        return label;
      }
    })
    .join(".");

const convertSanPattern = (type: string, pattern: string, convertDomain: (domainPattern: string) => string) => {
  if (!hasNonAscii(pattern)) return pattern;
  switch (type) {
    case CertSubjectAlternativeNameType.DNS_NAME:
      return convertDomain(pattern);
    case CertSubjectAlternativeNameType.EMAIL:
      return withEmailDomain(pattern, convertDomain);
    case CertSubjectAlternativeNameType.URI:
      try {
        return toAsciiUri(pattern, convertDomain);
      } catch {
        return pattern;
      }
    default:
      return pattern;
  }
};

/**
 * A policy pattern in the form requests are checked in, so a rule written with Unicode domain labels
 * still matches the converted request. Labels holding a wildcard or that can't be converted stay as written.
 */
export const toAsciiSanPattern = (type: string, pattern: string): string =>
  convertSanPattern(type, pattern, toAsciiDomainPattern);

/**
 * A policy pattern with its domain spelled the way requests are converted, and a URI's path, query and
 * fragment percent-encoded like the URIs it is matched against. Matched against toUnicodeSanValue of a
 * checked name.
 */
export const toUnicodeSanPattern = (type: string, pattern: string): string =>
  convertSanPattern(type, pattern, toMappedDomainPattern);

const toUnicodeDomain = (domain: string): string => {
  if (!PUNYCODE_LABEL_REGEX.test(domain) || NON_DOMAIN_ASCII_REGEX.test(domain)) return domain;
  const unicode = domainToUnicode(`${domain}${IPV4_GUARD_LABEL}`);
  return unicode.endsWith(IPV4_GUARD_LABEL) ? unicode.slice(0, -IPV4_GUARD_LABEL.length) : domain;
};

/**
 * A checked name with its punycode domain labels in Unicode, to match against a policy pattern whose
 * Unicode labels hold a wildcard and so have no punycode form.
 */
export const toUnicodeSanValue = (type: string, value: string): string => {
  switch (type) {
    case CertSubjectAlternativeNameType.DNS_NAME:
      return toUnicodeDomain(value);
    case CertSubjectAlternativeNameType.EMAIL:
      return withEmailDomain(value, toUnicodeDomain);
    case CertSubjectAlternativeNameType.URI: {
      const authorityMatch = URI_AUTHORITY_REGEX.exec(value);
      if (!authorityMatch) return value;
      const [, scheme, authority, rest] = authorityMatch;
      const [, userInfo, host, port] = URI_HOST_REGEX.exec(authority) ?? ["", "", authority, ""];
      return `${scheme}${userInfo}${toUnicodeDomain(host)}${port}${rest}`;
    }
    default:
      return value;
  }
};

const IRI_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// Only bytes 0x80 and up, so decoding never produces a delimiter such as / ? # or %.
const NON_ASCII_PERCENT_RUN_REGEX = new RE2(/(?:%[89a-fA-F][0-9a-fA-F])+/g);

const decodeNonAsciiPercentRuns = (text: string) =>
  text.replace(NON_ASCII_PERCENT_RUN_REGEX, (run) => {
    try {
      return IRI_DECODER.decode(Buffer.from(run.split("%").join(""), "hex"));
    } catch {
      return run;
    }
  });

/**
 * A URI pattern as written, with any percent-encoded non-ASCII characters decoded. Matched against
 * toIriSanValue, so a rule whose host can't be located (a wildcard scheme, no scheme) still matches.
 */
export const toIriSanPattern = (pattern: string): string => decodeNonAsciiPercentRuns(pattern);

const PERCENT_ESCAPE_REGEX = new RE2(/%[0-9a-fA-F]{2}/g);

// RFC 3986 treats the scheme, the host and the hex digits of a percent-escape as case-insensitive.
const toUriCaseInsensitiveForm = (uri: string): string => {
  const escapesUppercased = uri.replace(PERCENT_ESCAPE_REGEX, (escape) => escape.toUpperCase());
  const authorityMatch = URI_AUTHORITY_REGEX.exec(escapesUppercased);
  if (!authorityMatch) return escapesUppercased;
  const [, scheme, authority, rest] = authorityMatch;
  return `${scheme.toLowerCase()}${authority.toLowerCase()}${rest}`;
};

/**
 * A URI SAN with its host in Unicode and its percent-encoded non-ASCII characters decoded, or undefined
 * when converting that form back wouldn't give this value, apart from case where RFC 3986 ignores it.
 */
export const toIriSanValue = (value: string): string | undefined => {
  const iri = decodeNonAsciiPercentRuns(toUnicodeSanValue(CertSubjectAlternativeNameType.URI, value));
  const roundTrip = asciiFormOf(() => toAsciiUri(iri));
  return roundTrip !== undefined && toUriCaseInsensitiveForm(roundTrip) === toUriCaseInsensitiveForm(value)
    ? iri
    : undefined;
};
