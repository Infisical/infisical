import { LoginMethod, LoginPolicy } from "@app/domains/platform/instance-config-core/ce/module";
import { SsoPolicy } from "@app/domains/platform/organizations/ce/module";
import { AuthMethod, AuthTokenType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto";
import { BadRequestError, ForbiddenRequestError, UnauthorizedError } from "@app/lib/errors";

import { AuthModeAccountRecoveryTokenPayload, AuthModeSignUpTokenPayload } from "./auth-type";

const oauthLoginMethods = {
  [AuthMethod.GITHUB]: {
    loginMethod: LoginMethod.GITHUB,
    disabledMessage: "Login with Github is disabled by administrator."
  },
  [AuthMethod.GOOGLE]: {
    loginMethod: LoginMethod.GOOGLE,
    disabledMessage: "Login with Google is disabled by administrator."
  },
  [AuthMethod.GITLAB]: {
    loginMethod: LoginMethod.GITLAB,
    disabledMessage: "Login with Gitlab is disabled by administrator."
  }
} as const;

export type OAuthAuthMethod = keyof typeof oauthLoginMethods;

type TLoginMethodPolicy = Pick<LoginPolicy, "allows">;

export const isOAuthLoginMethodDisabled = (authMethod: OAuthAuthMethod, loginPolicy: TLoginMethodPolicy) =>
  !loginPolicy.allows(oauthLoginMethods[authMethod].loginMethod);

export const assertOAuthLoginMethodEnabled = ({
  authMethod,
  loginPolicy,
  canBypass = false
}: {
  authMethod: OAuthAuthMethod;
  loginPolicy: TLoginMethodPolicy;
  canBypass?: boolean;
}) => {
  if (!isOAuthLoginMethodDisabled(authMethod, loginPolicy) || canBypass) return;

  throw new BadRequestError({
    message: oauthLoginMethods[authMethod].disabledMessage,
    name: "Oauth 2 login"
  });
};

export const isSsoAuthMethod = (authMethod: AuthMethod) =>
  SsoPolicy.isSamlMethod(authMethod) || authMethod === AuthMethod.OIDC || authMethod === AuthMethod.LDAP;

/**
 * Whether a session counts as this root org's own SSO. The method alone is not enough: a SAML
 * session another org's IdP minted would otherwise satisfy this org's enforcement without its IdP,
 * MFA or deprovisioning ever seeing the login. Tokens issued before the claim existed carry no
 * issuer and are taken at their method, as before.
 */
export const isSsoSessionIssuedByOrg = ({
  authMethod,
  issuingRootOrgId,
  rootOrgId
}: {
  authMethod: AuthMethod;
  issuingRootOrgId?: string;
  rootOrgId: string;
}) => isSsoAuthMethod(authMethod) && (!issuingRootOrgId || issuingRootOrgId === rootOrgId);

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

export const validateSignUpAuthorization = (token: string, userId: string, validate = true) => {
  const appCfg = getConfig();
  const authTokenValue = extractBearerToken(token);

  const decodedToken = crypto.jwt().verify(authTokenValue, appCfg.AUTH_SECRET) as AuthModeSignUpTokenPayload;
  if (!validate) return decodedToken;

  if (decodedToken.authTokenType !== AuthTokenType.SIGNUP_TOKEN) throw new UnauthorizedError();
  if (decodedToken.userId !== userId) throw new UnauthorizedError();

  return decodedToken;
};

export const validatePasswordResetAuthorization = (token?: string) => {
  const appCfg = getConfig();
  const authTokenValue = extractBearerToken(token);

  const decodedToken = crypto.jwt().verify(authTokenValue, appCfg.AUTH_SECRET) as AuthModeAccountRecoveryTokenPayload;

  if (decodedToken.authTokenType !== AuthTokenType.ACCOUNT_RECOVERY_TOKEN) {
    throw new UnauthorizedError({
      message: `The provided authentication token type is not supported.`
    });
  }

  return decodedToken;
};

export const enforceUserLockStatus = (isLocked: boolean, temporaryLockDateEnd?: Date | null) => {
  if (isLocked) {
    throw new ForbiddenRequestError({
      name: "UserLocked",
      message:
        "User is locked due to multiple failed login attempts. An email has been sent to you in order to unlock your account. You can also reset your password to unlock your account."
    });
  }

  if (temporaryLockDateEnd) {
    const timeDiff = new Date().getTime() - temporaryLockDateEnd.getTime();
    if (timeDiff < 0) {
      const secondsDiff = (-1 * timeDiff) / 1000;
      const timeDisplay =
        secondsDiff > 60 ? `${Math.ceil(secondsDiff / 60)} minutes` : `${Math.ceil(secondsDiff)} seconds`;

      throw new ForbiddenRequestError({
        name: "UserLocked",
        message: `User is temporary locked due to multiple failed login attempts. Try again after ${timeDisplay}. You can also reset your password now to proceed.`
      });
    }
  }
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
