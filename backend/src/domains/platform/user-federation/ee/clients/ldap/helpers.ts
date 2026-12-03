import ldapjs from "@infisical/ldapjs";

import { logger } from "@app/lib/logger";
import { sanitizeUrlForLog } from "@app/lib/logger/sanitize-url";

export const isValidLdapFilter = (filter: string) => {
  try {
    ldapjs.parseFilter(filter);
    return true;
  } catch (error) {
    logger.error(error, "Invalid LDAP filter");
    return false;
  }
};

// The server URL can carry credentials in its userinfo or query
export const sanitizeLdapConfigAuditFields = <T extends object & { url?: string }>(fields: T): T =>
  fields.url ? { ...fields, url: sanitizeUrlForLog(fields.url) } : fields;

/**
 * Extract the value of the first CN RDN from an LDAP DN string.
 * RFC 4514 attribute types are case-insensitive.
 *
 * Expects the ldapjs DN.toString() serialization, which hex-escapes commas
 * inside values (\2c), so splitting on "," cannot cut a value in half. A raw
 * RFC 4514 string using the alternative `\,` escape form would be split
 * mid-value; do not pass DNs from other sources.
 */
export const extractCnFromDn = (dn: string): string | undefined => {
  const cnRdn = dn
    .split(",")
    .map((rdn) => rdn.trim())
    .find((rdn) => rdn.slice(0, 3).toLowerCase() === "cn=");

  return cnRdn?.substring(3);
};
