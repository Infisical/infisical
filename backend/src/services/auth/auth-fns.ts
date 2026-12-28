import { UnauthorizedError } from "@app/lib/errors";

export const extractBearerToken = (token?: string): string => {
  if (!token) {
    throw new UnauthorizedError({ message: "Missing Authorization Header in the request header." });
  }
  const [authTokenType, authTokenValue] = token.split(" ", 2) as [string, string];
  if (!authTokenType) {
    throw new UnauthorizedError({ message: "Missing Authorization Header in the request header." });
  }
  if (authTokenType.toLowerCase() !== "bearer") {
    throw new UnauthorizedError({
      message: `The provided authentication type '${authTokenType}' is not supported.`
    });
  }
  if (!authTokenValue) {
    throw new UnauthorizedError({
      message: "Missing Authorization Body in the request header"
    });
  }
  return authTokenValue;
};

/*
 * The org that invited a user who has not accepted yet: the org the signup token was issued for,
 * and only when it is still one of the user's own pending invitations, since the token outlives the
 * invitation it was minted for. Nothing else identifies the invite a signup came from, and a user
 * can be invited by several orgs before accepting, so anything inferred from the memberships alone
 * would group the signup under an org that did not recruit them. Attribute nothing instead.
 */
export const resolveInvitingOrgId = (pendingInviteMemberships: { scopeOrgId: string }[], invitedOrgId?: string) =>
  invitedOrgId && pendingInviteMemberships.some((membership) => membership.scopeOrgId === invitedOrgId)
    ? invitedOrgId
    : undefined;
