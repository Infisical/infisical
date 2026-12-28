import { FastifyReply } from "fastify";

import { ProviderAuthResult, TProviderAuthCallback } from "@app/domains/platform/user-accounts/ce/module";
import { addAuthOriginDomainCookie, setRefreshTokenCookie } from "@app/server/lib/cookie";

// Where a finished SSO sign-in sends the browser: org selection with a new session, whose cookies this sets, or SSO
// sign-up with its token. Null for any other result, which each router refuses in its own way.
export const ssoCallbackUrl = (
  res: FastifyReply,
  passportResult: TProviderAuthCallback,
  {
    siteUrl,
    httpsEnabled,
    setAuthOriginCookie
  }: { siteUrl: string | undefined; httpsEnabled: boolean; setAuthOriginCookie: boolean }
): string | null => {
  const cbPort = passportResult.callbackPort;

  if (passportResult.result === ProviderAuthResult.SESSION) {
    setRefreshTokenCookie(res, passportResult.tokens.refresh, httpsEnabled);
    if (setAuthOriginCookie) addAuthOriginDomainCookie(res);
    const sessionUrl = new URL("/login/select-organization", siteUrl);
    if (cbPort) sessionUrl.searchParams.set("callback_port", String(cbPort));
    return sessionUrl.toString();
  }

  if (passportResult.result === ProviderAuthResult.SIGNUP_REQUIRED) {
    const signupUrl = new URL("/signup/sso", siteUrl);
    signupUrl.searchParams.set("token", passportResult.signupToken);
    if (cbPort) signupUrl.searchParams.set("callback_port", String(cbPort));
    return signupUrl.toString();
  }

  return null;
};
