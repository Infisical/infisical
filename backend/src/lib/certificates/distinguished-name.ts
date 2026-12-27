import * as x509 from "@peculiar/x509";

import { hasNonAscii, nonAsciiDomainComponentError } from "@app/services/certificate-common/certificate-idn-fns";

export type TDNParts = {
  commonName?: string;
  organization?: string;
  ou?: string;
  country?: string;
  province?: string;
  locality?: string;
  domainComponents?: string[];
};

// x509.Name reads a value that starts with # as hex-encoded DER, so "#0c0d2a2e..." would be signed as
// "*.example.com". Escaping the # keeps the value literal, matching what the policy checked.
export const escapeLeadingHash = (value: string) => (value.startsWith("#") ? `\\${value}` : value);

// IA5String keeps only the low byte of each character, so "Ī" would be written as "*".
export const assertDomainComponentAscii = (value: string) => {
  if (hasNonAscii(value)) {
    throw nonAsciiDomainComponentError(value);
  }
};

/**
 * Builds the subject from parts. x509.Name reads each value once (see normalizeSubjectValue) and
 * stores it typed, so never turn the result into text and parse it back for signing, which would
 * read the values a second time.
 */
export const createDistinguishedName = (parts: TDNParts): x509.Name => {
  const jsonName: Array<{ [type: string]: string[] }> = [];
  const push = (type: string, value: string) => jsonName.push({ [type]: [escapeLeadingHash(value)] });

  if (parts.domainComponents) {
    for (const dc of [...parts.domainComponents].reverse()) {
      if (dc) push("DC", dc);
    }
  }
  if (parts.country) push("C", parts.country);
  if (parts.organization) push("O", parts.organization);
  if (parts.ou) push("OU", parts.ou);
  if (parts.province) push("ST", parts.province);
  if (parts.commonName) push("CN", parts.commonName);
  if (parts.locality) push("L", parts.locality);

  const name = new x509.Name(jsonName);
  name.getField("DC").forEach(assertDomainComponentAscii);
  return name;
};

export const DOMAIN_COMPONENT_RDN_KEYS = new Set(["DC", "0.9.2342.19200300.100.1.25"]);

/**
 * Helper to get the last value of a DN attribute from an x509 Name object.
 * Returns the last value for backward compatibility with the old parsing behavior
 * which used loop assignment (last occurrence wins for multi-valued attributes).
 */
const getNameField = (name: x509.Name, field: string): string | undefined => {
  const values = name.getField(field);
  return values.length > 0 ? values[values.length - 1] : undefined;
};

/**
 * Reads a DC chain into display order, most specific component first. An RDNSequence is encoded
 * root-first, so the encoded order is reversed. Reading it any other way would let the same bytes
 * denote two different domains, and a CSR forwarded to an external CA keeps whatever it encoded.
 */
const extractDomainComponentsInDisplayOrder = (name: x509.Name): string[] | undefined => {
  const domainComponents = name
    .toJSON()
    .flatMap((rdn) =>
      Object.entries(rdn).flatMap(([key, values]) => (DOMAIN_COMPONENT_RDN_KEYS.has(key) ? values : []))
    );

  if (domainComponents.length === 0) return undefined;

  return domainComponents.reverse();
};

/**
 * Extract DN parts directly from an x509 Name object.
 * This is the preferred method as it uses the library's built-in RFC 4514 parsing.
 */
export const extractDnParts = (name: x509.Name): TDNParts => {
  return {
    country: getNameField(name, "C"),
    organization: getNameField(name, "O"),
    ou: getNameField(name, "OU"),
    province: getNameField(name, "ST"),
    commonName: getNameField(name, "CN"),
    locality: getNameField(name, "L"),
    domainComponents: extractDomainComponentsInDisplayOrder(name)
  };
};
