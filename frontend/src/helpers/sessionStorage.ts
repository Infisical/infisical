import { SessionStorageKeys } from "@app/const";

const LOGIN_REDIRECT_TTL_MS = 300_000;
const LOGIN_REDIRECT_KEY = SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL;

// Auth hand-off pages are not destinations. An expired request on one of these
// pages must not overwrite an existing continuation or create a login loop.
const AUTH_PATHS = [
  "/login",
  "/signup",
  "/admin/signup",
  "/email-not-verified",
  "/account-recovery",
  "/account-recovery-reset",
  "/requestnewinvite",
  "/signupinvite",
  "/cli-redirect",
  "/organizations/none",
  "/organizations/onboarding"
];

const getContinuationUrl = (rawUrl: string, organizationId?: string): URL | undefined => {
  const url = new URL(rawUrl);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.origin !== window.location.origin ||
    url.username ||
    url.password
  ) {
    return undefined;
  }

  const pathname = url.pathname.startsWith("/v4/") ? url.pathname.slice(3) : url.pathname;
  if (AUTH_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`))) {
    return undefined;
  }

  const pathOrgId = pathname.match(/^\/organizations\/([^/]+)(?:\/|$)/)?.[1];
  if (organizationId && pathOrgId && pathOrgId !== organizationId) return undefined;

  return url;
};

export const storeLoginRedirectUrl = (rawUrl = window.location.href) => {
  try {
    const absoluteUrl = rawUrl.startsWith("/")
      ? new URL(rawUrl, window.location.origin).href
      : rawUrl;
    const url = getContinuationUrl(absoluteUrl);
    if (!url) return;

    sessionStorage.setItem(
      LOGIN_REDIRECT_KEY,
      JSON.stringify({
        expiry: new Date(Date.now() + LOGIN_REDIRECT_TTL_MS).toISOString(),
        data: url.href
      })
    );
  } catch {
    // Storage can be unavailable. Authentication must still work.
  }
};

const readLoginRedirectUrl = (organizationId: string | undefined, consume: boolean) => {
  try {
    const stored = sessionStorage.getItem(LOGIN_REDIRECT_KEY);
    if (!stored) return undefined;
    if (consume) sessionStorage.removeItem(LOGIN_REDIRECT_KEY);

    const { expiry, data } = JSON.parse(stored) as { expiry?: unknown; data?: unknown };
    if (typeof expiry !== "string" || typeof data !== "string") return undefined;

    const expiryTime = Date.parse(expiry);
    if (!Number.isFinite(expiryTime) || expiryTime <= Date.now()) return undefined;

    // Keep the absolute URL. A pathname beginning with // is not safe to use as
    // a standalone navigation target, even if its parsed origin was valid.
    return getContinuationUrl(data, organizationId)?.href;
  } catch {
    return undefined;
  }
};

export const peekLoginRedirectUrl = () => readLoginRedirectUrl(undefined, false);

/** Retrieves and consumes a valid continuation after authentication. */
export const consumeLoginRedirectUrl = (organizationId?: string): string | undefined =>
  readLoginRedirectUrl(organizationId, true);

type OrganizationLoginNavigationOptions = {
  organizationId: string;
  isMfaEnabled: boolean;
  callbackPort?: number;
  needsFactorSetup?: boolean;
  redirectTo?: string;
};

/**
 * The organization picker owns the final navigation. Do not consume a browser
 * continuation while an MFA challenge, CLI callback, or factor setup takes precedence.
 */
export const resolveOrganizationLoginNavigation = ({
  organizationId,
  isMfaEnabled,
  callbackPort,
  needsFactorSetup,
  redirectTo
}: OrganizationLoginNavigationOptions) => {
  if (isMfaEnabled) return { kind: "mfa" } as const;
  if (callbackPort) return { kind: "cli", callbackPort } as const;
  if (needsFactorSetup) return { kind: "factor-setup" } as const;
  if (redirectTo?.startsWith(`/organizations/${organizationId}/`)) {
    return { kind: "explicit", href: redirectTo } as const;
  }

  const href = consumeLoginRedirectUrl(organizationId);
  return href ? ({ kind: "continuation", href } as const) : ({ kind: "projects" } as const);
};
