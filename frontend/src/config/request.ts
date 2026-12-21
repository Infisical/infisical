import axios, { AxiosHeaders, AxiosRequestConfig } from "axios";
import { addSeconds, formatISO } from "date-fns";

import { createNotification } from "@app/components/notifications";
import SecurityClient from "@app/components/utilities/SecurityClient";
import { SessionStorageKeys } from "@app/const";
import {
  getBlockedMessage,
  isAccountBlockedError,
  saveAccountBlockedMessage
} from "@app/helpers/blocklist";
import { getTabCertManagerProjectIdForRequest } from "@app/helpers/certManagerActiveProject";
import { fetchAuthToken } from "@app/hooks/api/auth/refresh";
import {
  getAuthToken,
  getMfaTempToken,
  getSignupTempToken,
  setAuthToken
} from "@app/hooks/api/reactQuery";

export const apiRequest = axios.create({
  baseURL: "/",
  headers: {
    "Content-Type": "application/json"
  }
});

const TOKEN_EXPIRED_MESSAGE = "your token has expired. please re-authenticate.";
const SESSION_INVALID_MESSAGE = "your session is no longer valid, please re-authenticate";

type AuthRequestConfig = AxiosRequestConfig & {
  infisicalRetry?: boolean;
  infisicalSessionToken?: boolean;
};

const getAuthorizationHeader = (config?: AxiosRequestConfig) => {
  const headers = config?.headers;
  const header = headers instanceof AxiosHeaders ? headers.get("Authorization") : undefined;
  if (typeof header === "string") return header;
  if (typeof headers?.Authorization === "string") return headers.Authorization;
  if (typeof headers?.authorization === "string") return headers.authorization;
  return undefined;
};

apiRequest.interceptors.request.use((config) => {
  const requestConfig = config as AuthRequestConfig;
  const tabProjectId = getTabCertManagerProjectIdForRequest(config.url);
  const body = config.data as { projectId?: unknown } | undefined;
  const { params } = config;
  const namesProject =
    (params instanceof URLSearchParams
      ? params.has("projectId")
      : Boolean((params as { projectId?: unknown } | undefined)?.projectId)) ||
    Boolean(config.url?.includes("projectId=")) ||
    (typeof body === "object" && body !== null && "projectId" in body);
  if (tabProjectId && !namesProject) {
    if (params instanceof URLSearchParams) {
      const nextParams = new URLSearchParams(params);
      nextParams.set("projectId", tabProjectId);
      // eslint-disable-next-line no-param-reassign
      config.params = nextParams;
    } else {
      // eslint-disable-next-line no-param-reassign
      config.params = { ...params, projectId: tabProjectId };
    }
  }

  // Skip auto-injection if the caller already set an Authorization header
  if (getAuthorizationHeader(config)) return config;

  const signupTempToken = getSignupTempToken();
  const mfaTempToken = getMfaTempToken();
  const token = getAuthToken();

  if (config.headers) {
    if (mfaTempToken) {
      // eslint-disable-next-line no-param-reassign
      config.headers.Authorization = `Bearer ${mfaTempToken}`;
    } else if (token) {
      // eslint-disable-next-line no-param-reassign
      config.headers.Authorization = `Bearer ${token}`;
      requestConfig.infisicalSessionToken = true;
    } else if (signupTempToken) {
      // eslint-disable-next-line no-param-reassign
      config.headers.Authorization = `Bearer ${signupTempToken}`;
    }
  }

  return config;
});

let isRedirecting = false;

const resetRedirectingFlag = () => {
  isRedirecting = false;
};

let refreshPromise: Promise<string> | null = null;

export const isTokenExpiredError = (data?: { message?: string; error?: string } | string) => {
  if (!data) return false;

  if (typeof data === "string") {
    const lower = data.toLowerCase();
    return (
      lower.includes("token expired") ||
      lower.includes("stalesession") ||
      lower.includes("session is no longer valid")
    );
  }

  if (data.error === "TokenError") return data.message?.toLowerCase() === TOKEN_EXPIRED_MESSAGE;
  if (data.error === "StaleSession") return true;
  if (data.error === "InvalidToken") {
    return data.message?.toLowerCase() === SESSION_INVALID_MESSAGE;
  }
  if (data.error) return false;

  const lower = data.message?.toLowerCase() || "";
  return (
    lower.includes("token expired") ||
    lower.includes("stalesession") ||
    lower.includes("session is no longer valid")
  );
};

const SSO_SESSION_REFUSED_ERRORS = ["OrgSsoRequired", "ForeignSsoSession"];

// Otherwise the refresh cookie would mint a new token for the refused session, so end it server-side and clear
// client state before the login page loads. Plain axios so the refused token isn't sent and we skip the interceptors.
const endRefusedSession = async () => {
  // Bounded, so an unreachable server can't hold the user on the page; local cleanup runs either way.
  await axios
    .post("/api/v1/auth/logout", undefined, { withCredentials: true, timeout: 5000 })
    .catch((err) => console.warn("Error ending the refused session:", err));
  try {
    const { clearSession } = await import("@app/hooks/api/users/queries");
    clearSession();
  } catch (err) {
    console.warn("Error clearing the refused session:", err);
  }
};

const signOutToLogin = ({
  title,
  text,
  endSession = false
}: {
  title: string;
  text: string;
  endSession?: boolean;
}) => {
  isRedirecting = true;

  try {
    setAuthToken("");
    SecurityClient.setToken("");
  } catch (err) {
    console.warn("Error clearing tokens:", err);
  }

  createNotification({ type: "error", title, text });

  try {
    sessionStorage.setItem(
      SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL,
      JSON.stringify({
        expiry: formatISO(addSeconds(new Date(), 300)),
        data: window.location.href
      })
    );
  } catch (err) {
    console.warn("Could not save redirect URL to sessionStorage:", err);
  }

  const ended = endSession ? endRefusedSession() : Promise.resolve();
  setTimeout(() => {
    ended.finally(() => {
      window.location.href = "/login";
    });
  }, 2000);

  setTimeout(resetRedirectingFlag, 3000);
};

apiRequest.interceptors.response.use(
  (response) => response,
  async (error) => {
    const { response, config } = error;
    const requestConfig = config as AuthRequestConfig;

    if (
      response &&
      (response.status === 401 || response.status === 403) &&
      isTokenExpiredError(response.data) &&
      requestConfig.infisicalSessionToken &&
      !requestConfig.infisicalRetry
    ) {
      requestConfig.infisicalRetry = true;

      try {
        // Deduplicate concurrent refresh attempts
        if (!refreshPromise) {
          refreshPromise = fetchAuthToken()
            .then((data) => data.token)
            .finally(() => {
              refreshPromise = null;
            });
        }

        const newToken = await refreshPromise;

        // Retry the original request with the new token
        config.headers.Authorization = `Bearer ${newToken}`;
        return await apiRequest(config);
      } catch {
        // Refresh failed — clear session and redirect to login
        if (!isRedirecting) {
          signOutToLogin({
            title: "Session Expired",
            text: "Your session has expired. Redirecting to login page..."
          });
          return Promise.reject(new Error("Session expired - redirecting to login"));
        }
      }
    }

    // The org's SSO policy refuses this session (enforced after sign-in, or issued by another org's IdP). A refreshed
    // token would be refused too, so sign out.
    if (
      response &&
      response.status === 401 &&
      SSO_SESSION_REFUSED_ERRORS.includes(response.data?.error) &&
      getAuthToken() &&
      !isRedirecting
    ) {
      signOutToLogin({ title: "Sign in again", text: response.data?.message, endSession: true });
      return Promise.reject(
        new Error("Session refused by organization SSO policy - redirecting to login")
      );
    }

    // Every request from a blocked account is refused, so end the session and show the reason.
    if (isAccountBlockedError(error) && !isRedirecting) {
      isRedirecting = true;
      saveAccountBlockedMessage(getBlockedMessage(error));
      try {
        setAuthToken("");
        SecurityClient.setToken("");
      } catch (err) {
        console.warn("Error clearing tokens:", err);
      }
      endRefusedSession().finally(() => {
        window.location.href = "/account-blocked";
      });
      return Promise.reject(error);
    }

    return Promise.reject(error);
  }
);
