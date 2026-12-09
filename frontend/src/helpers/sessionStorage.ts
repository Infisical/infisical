import { SessionStorageKeys } from "@app/const";

const LOGIN_REDIRECT_TTL_MS = 300_000;

export const storeLoginRedirectUrl = () => {
  sessionStorage.setItem(
    SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL,
    JSON.stringify({
      expiry: new Date(Date.now() + LOGIN_REDIRECT_TTL_MS).toISOString(),
      data: window.location.href
    })
  );
};

/**
 * Retrieves and consumes the stored login redirect URL (e.g., from deep links like /pam/access).
 * Returns the URL if valid and not expired, otherwise undefined.
 */
export const consumeLoginRedirectUrl = (): string | undefined => {
  const loginRedirectInfo = sessionStorage.getItem(
    SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL
  );
  if (!loginRedirectInfo) return undefined;

  sessionStorage.removeItem(SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL);

  try {
    const { expiry, data: redirectUrl } = JSON.parse(loginRedirectInfo) as {
      expiry: string;
      data: string;
    };
    if (typeof expiry !== "string" || typeof redirectUrl !== "string") {
      return undefined;
    }

    const expiryTime = Date.parse(expiry);
    if (!Number.isFinite(expiryTime) || expiryTime <= Date.now()) {
      return undefined;
    }

    const url = new URL(redirectUrl);

    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.origin !== window.location.origin
    ) {
      return undefined;
    }

    return url.href;
  } catch {
    // Invalid JSON - ignore
  }
  return undefined;
};
