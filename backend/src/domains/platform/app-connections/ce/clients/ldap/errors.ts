import { RuleViolationError } from "@app/domains/lib/errors";
import { GatewayTimeoutError } from "@app/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { isLdapSearchTimeout } from "@app/lib/ldap/ldap-search-fns";
import { logger } from "@app/lib/logger";

export type LdapReferralError = Error & {
  dn: string;
  code: number;
  referrals: string[];
  referralSource?: "search" | "modify";
};

/**
 * Checks if an error is an LDAP Referral (code 10) without requiring `dn` to be populated.
 * Useful for search referrals where ldapjs sets `dn` to null.
 */
export const isLdapReferral = (err: unknown): boolean => {
  if (!(err instanceof Error)) return false;
  const ldapErr = err as Error & { name?: string; code?: number };
  return ldapErr.name === "ReferralError" && ldapErr.code === 10;
};

/**
 * Type guard for a fully-formed LDAP Referral: code 10 with `dn` (string) and `referrals` (array).
 * `referrals` carries the actual target URLs from the LDAPResult, which is the primary source for determining the chase target.
 */
export const isLdapReferralError = (err: unknown): err is LdapReferralError => {
  if (!isLdapReferral(err)) return false;
  const ldapErr = err as Error & { dn?: unknown; code?: unknown; referrals?: unknown };
  return typeof ldapErr.dn === "string" && typeof ldapErr.code === "number" && Array.isArray(ldapErr.referrals);
};

export class LdapTargetConfigurationError extends RuleViolationError {}

export const withActiveDirectoryErrors =
  (connection: { id: string; name: string }) =>
  (err: unknown): never => {
    if (err instanceof LdapTargetConfigurationError) throw err;
    logger.warn({ err }, `Unable to search Active Directory [connectionId=${connection.id}]`);
    if (err instanceof GatewayTimeoutError) {
      throw new GatewayTimeoutError({
        message: `Could not search Active Directory with the LDAP connection '${connection.name}': ${err.message} Try again.`,
        error: err
      });
    }
    const details = isBadRequestError(err) ? ` Details: ${err.message}` : "";
    throw new RuleViolationError({
      message: `Could not search Active Directory with the LDAP connection '${connection.name}'. Check that the directory is reachable and the connection's credentials are valid.${details}`
    });
  };

export const mapDirectorySearchError =
  (timeLimitSeconds: number) =>
  ({ err, status }: { err?: Error; status?: number }) =>
    isLdapSearchTimeout({ err, status })
      ? new GatewayTimeoutError({
          message: `The directory did not answer within ${timeLimitSeconds} seconds.`,
          error: err
        })
      : new RuleViolationError({
          message: err
            ? `Unable to read from the directory: ${err.message}`
            : `Unable to read from the directory: the LDAP server returned status ${status}`
        });
