import { addSeconds, formatISO } from "date-fns";

import { SessionStorageKeys } from "@app/const";

// Long enough to find a password and finish SSO/MFA before returning to the requested URL.
export const LOGIN_REDIRECT_TTL_SECONDS = 300;

const NON_CONTINUATION_PATH_PREFIXES = [
  "/login",
  "/signup",
  "/email-not-verified",
  "/account-recovery",
  "/requestnewinvite",
  "/signupinvite",
  "/cli-redirect",
  "/organizations/none",
  "/organizations/onboarding",
  "/v4/login",
  "/v4/signup",
  "/v4/email-not-verified",
  "/v4/account-recovery",
  "/v4/requestnewinvite",
  "/v4/signupinvite",
  "/v4/cli-redirect",
  "/v4/organizations/none",
  "/v4/organizations/onboarding"
];

const isNonContinuationPath = (pathname: string) =>
  NON_CONTINUATION_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );

const normalizeSameOriginContinuationUrl = (rawUrl: string): string | undefined => {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("\\")) return undefined;

  try {
    const parsed = new URL(trimmed, window.location.origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.origin !== window.location.origin) return undefined;
    if (!parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//")) return undefined;
    if (isNonContinuationPath(parsed.pathname)) return undefined;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return undefined;
  }
};

const extractRedirectOrgId = (pathname: string): string | undefined => {
  const match = pathname.match(/^\/(?:v4\/)?organizations\/([^/]+)(?:\/|$)/);
  return match?.[1];
};

/**
 * Persists a same-origin continuation URL so the user returns to their original destination
 * after completing authentication, SSO, MFA, and organization selection.
 */
export const saveLoginRedirectUrl = (
  rawUrl: string = window.location.href,
  ttlSeconds: number = LOGIN_REDIRECT_TTL_SECONDS
): boolean => {
  const normalizedUrl = normalizeSameOriginContinuationUrl(rawUrl);
  if (!normalizedUrl) return false;

  try {
    sessionStorage.setItem(
      SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL,
      JSON.stringify({
        expiry: formatISO(addSeconds(new Date(), ttlSeconds)),
        data: normalizedUrl
      })
    );
    return true;
  } catch {
    return false;
  }
};

/**
 * Retrieves and consumes the stored login redirect URL (e.g., from deep links like /pam/access).
 * Validates expiry, same-origin safety, and (when provided) organization scope.
 */
export const consumeLoginRedirectUrl = ({ organizationId }: { organizationId?: string } = {}):
  | string
  | undefined => {
  const loginRedirectInfo = sessionStorage.getItem(
    SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL
  );
  if (!loginRedirectInfo) return undefined;

  sessionStorage.removeItem(SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL);

  try {
    const { expiry, data: redirectUrl } = JSON.parse(loginRedirectInfo) as {
      expiry?: unknown;
      data?: unknown;
    };
    if (typeof expiry !== "string" || typeof redirectUrl !== "string") return undefined;

    const expiryMs = Date.parse(expiry);
    if (!Number.isFinite(expiryMs) || Date.now() >= expiryMs) return undefined;

    const normalizedUrl = normalizeSameOriginContinuationUrl(redirectUrl);
    if (!normalizedUrl) return undefined;

    const pathOrgId = extractRedirectOrgId(new URL(normalizedUrl, window.location.origin).pathname);
    if (organizationId && pathOrgId && pathOrgId !== organizationId) {
      return undefined;
    }

    return normalizedUrl;
  } catch {
    // Invalid JSON - ignore
  }
  return undefined;
};
