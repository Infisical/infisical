import axios, { AxiosRequestConfig, isAxiosError } from "axios";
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

apiRequest.interceptors.request.use((config) => {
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
  if (config.headers?.Authorization) return config;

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

const isTokenExpiredError = (message: string) => {
  const lower = message.toLowerCase();
  return lower.includes("token expired") || lower.includes("session is no longer valid");
};

apiRequest.interceptors.response.use(
  (response) => response,
  async (error) => {
    const { response, config } = error;

    if (response?.data instanceof Blob) {
      await response.data
        .text()
        .then((text: string) => {
          const parsed: unknown = JSON.parse(text);
          if (parsed && typeof parsed === "object") {
            response.data = parsed;
          }
        })
        .catch(() => undefined);
    }

    if (
      response &&
      response.status === 401 &&
      isTokenExpiredError(response.data?.message || "") &&
      getAuthToken() &&
      !(config as AxiosRequestConfig & { infisicalRetry?: boolean }).infisicalRetry
    ) {
      (config as AxiosRequestConfig & { infisicalRetry?: boolean }).infisicalRetry = true;

      let newToken: string;
      try {
        // Deduplicate concurrent refresh attempts
        if (!refreshPromise) {
          refreshPromise = fetchAuthToken()
            .then((data) => data.token)
            .finally(() => {
              refreshPromise = null;
            });
        }

        newToken = await refreshPromise;
      } catch {
        // Refresh failed — clear session and redirect to login
        if (!isRedirecting) {
          signOutToLogin({
            title: "Session Expired",
            text: "Your session has expired. Redirecting to login page..."
          });
          return Promise.reject(
            Object.assign(new Error("Session expired - redirecting to login"), {
              handledByInterceptor: true
            })
          );
        }
        return Promise.reject(error);
      }

      // Retry the original request with the new token
      config.headers.Authorization = `Bearer ${newToken}`;
      try {
        return await apiRequest(config);
      } catch (retryError) {
        const retryResp = isAxiosError(retryError) ? retryError.response : undefined;
        if (
          retryResp?.status === 401 &&
          isTokenExpiredError(retryResp.data?.message || "") &&
          !isRedirecting
        ) {
          signOutToLogin({
            title: "Session Expired",
            text: "Your session has expired. Redirecting to login page..."
          });
          return Promise.reject(
            Object.assign(new Error("Session expired - redirecting to login"), {
              handledByInterceptor: true
            })
          );
        }
        return Promise.reject(retryError);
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
        Object.assign(
          new Error("Session refused by organization SSO policy - redirecting to login"),
          { handledByInterceptor: true }
        )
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
