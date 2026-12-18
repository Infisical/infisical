import { MutationCache, QueryClient } from "@tanstack/react-query";
import axios from "axios";

import { createNotification } from "@app/components/notifications";
import {
  ForbiddenErrorDetails,
  MissingPermissionsDetails,
  ValidationErrorDetails
} from "@app/components/notifications/ErrorToastDetails";

import { ApiErrorTypes, TApiErrors } from "./types";
// this is saved in react-query cache
export const SIGNUP_TEMP_TOKEN_CACHE_KEY = ["infisical__signup-temp-token"];
export const MFA_TEMP_TOKEN_CACHE_KEY = ["infisical__mfa-temp-token"];
export const AUTH_TOKEN_CACHE_KEY = ["infisical__auth-token"];

const reportedErrors = new WeakSet<object>();

export const wasErrorReported = (error: unknown) =>
  typeof error === "object" && error !== null && reportedErrors.has(error);

export const onRequestError = (
  error: unknown,
  _variables?: unknown,
  _context?: unknown,
  mutation?: { meta?: Record<string, unknown> }
) => {
  // For a mutation whose caller shows every failure in place, where a toast would repeat it.
  if (mutation?.meta?.skipErrorToast) return;
  if (axios.isAxiosError(error)) {
    const serverResponse = error.response?.data as TApiErrors;
    const handledErrorCodes = mutation?.meta?.handledErrorCodes;

    if (
      typeof serverResponse?.error === "string" &&
      Array.isArray(handledErrorCodes) &&
      handledErrorCodes.includes(serverResponse.error)
    ) {
      return;
    }

    if (
      serverResponse?.error === ApiErrorTypes.ValidationError &&
      mutation?.meta?.skipValidationToast
    ) {
      return;
    }
    // The axios interceptor ends the session and shows the blocked page.
    if (serverResponse?.error === ApiErrorTypes.AccountBlocked) {
      return;
    }
    reportedErrors.add(error);

    if (serverResponse?.error === ApiErrorTypes.ValidationError) {
      const validationMessage: unknown = serverResponse.message;
      let requestBody: Record<string, unknown> | undefined;
      try {
        const configData = error.config?.data;
        requestBody =
          typeof configData === "string"
            ? JSON.parse(configData)
            : (configData as Record<string, unknown>);
      } catch {
        requestBody = undefined;
      }

      const toastIdRef: { current: string | number | undefined } = { current: undefined };
      toastIdRef.current = createNotification({
        title: "Validation Error",
        type: "error",
        text:
          typeof validationMessage === "string"
            ? validationMessage
            : "Please check the input and try again.",
        callToAction: (
          <ValidationErrorDetails
            serverResponse={serverResponse}
            requestBody={requestBody}
            toastIdRef={toastIdRef}
          />
        ),
        copyActions: [
          {
            value: serverResponse.reqId,
            name: "Request ID",
            label: `Request ID: ${serverResponse.reqId}`
          }
        ]
      });
      return;
    }
    if (serverResponse?.error === ApiErrorTypes.ForbiddenError) {
      const toastIdRef: { current: string | number | undefined } = { current: undefined };
      toastIdRef.current = createNotification({
        title: "Forbidden Access",
        type: "error",
        text: `${serverResponse.message}.`,
        callToAction: serverResponse?.details?.length ? (
          <ForbiddenErrorDetails details={serverResponse.details} toastIdRef={toastIdRef} />
        ) : undefined,
        copyActions: [
          {
            value: serverResponse.reqId,
            name: "Request ID",
            label: `Request ID: ${serverResponse.reqId}`
          }
        ]
      });
      return;
    }
    if (serverResponse?.error === ApiErrorTypes.PermissionBoundaryError) {
      const missingPermissions = serverResponse.details?.missingPermissions ?? [];
      const toastIdRef: { current: string | number | undefined } = { current: undefined };
      toastIdRef.current = createNotification({
        title: "Permission Denied",
        type: "error",
        text: `${serverResponse.message}${serverResponse.message.endsWith(".") ? "" : "."}`,
        callToAction: missingPermissions.length ? (
          <MissingPermissionsDetails
            missingPermissions={missingPermissions}
            toastIdRef={toastIdRef}
          />
        ) : undefined,
        copyActions: [
          {
            value: serverResponse.reqId,
            name: "Request ID",
            label: `Request ID: ${serverResponse.reqId}`
          }
        ]
      });
      return;
    }
    const errorMessage =
      serverResponse?.message || "An unexpected error occurred. Please try again.";

    const status = error.response?.status;
    let title = "Request failed";
    if (status === 400) title = "Bad Request";
    else if (status === 429) title = "Too many requests";
    else if (status && status >= 500) title = "Server error";

    createNotification({
      title,
      type: "error",
      text: `${errorMessage}${errorMessage.endsWith(".") ? "" : "."}`,
      copyActions: serverResponse?.reqId
        ? [
            {
              value: serverResponse.reqId,
              name: "Request ID",
              label: `Request ID: ${serverResponse.reqId}`
            }
          ]
        : undefined
    });
  }
};

export const queryClient = new QueryClient({
  mutationCache: new MutationCache({
    onError: onRequestError
  }),
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: 1,
      staleTime: 60_000 // 60s — prevents refetch on every component mount/remount
    }
  }
});

// memory token storage will be moved to apiRequest module until securityclient is completely depreciated
// then all the getters will be also hidden scoped to apiRequest only
const MemoryTokenStorage = () => {
  let authToken: string;

  return {
    setToken: (token: string) => {
      authToken = token;
    },
    getToken: () => authToken
  };
};

const signUpTempTokenStorage = MemoryTokenStorage();
const mfaAuthTokenStorage = MemoryTokenStorage();
const authTokenStorage = MemoryTokenStorage();

// set token in memory cache
export const setSignupTempToken = signUpTempTokenStorage.setToken;

export const setMfaTempToken = mfaAuthTokenStorage.setToken;

export const setAuthToken = authTokenStorage.setToken;

export const getSignupTempToken = signUpTempTokenStorage.getToken;
export const getMfaTempToken = mfaAuthTokenStorage.getToken;
export const getAuthToken = authTokenStorage.getToken;

export const isLoggedIn = () => Boolean(getAuthToken());
