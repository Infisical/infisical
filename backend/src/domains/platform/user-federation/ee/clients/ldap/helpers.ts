import ldapjs from "@infisical/ldapjs";

import { logger } from "@app/lib/logger";

export const isValidLdapFilter = (filter: string) => {
  try {
    ldapjs.parseFilter(filter);
    return true;
  } catch (error) {
    logger.error(error, "Invalid LDAP filter");
    return false;
  }
};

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
