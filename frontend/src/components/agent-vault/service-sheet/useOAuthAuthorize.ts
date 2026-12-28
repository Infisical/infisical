import { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";

import {
  AgentVaultOauthAuthorizationStatus,
  isTerminalOauthAuthorizationError,
  useCreateAgentVaultOauthAuthorization,
  useGetAgentVaultOauthAuthorization,
  useStartAgentVaultOauthVariableSignIn
} from "@app/hooks/api/agentVault";
import {
  TAgentVaultOauthAuthorization,
  TAgentVaultOauthVariableSignInStart,
  TCreateAgentVaultOauthAuthorizationDTO,
  TStartAgentVaultOauthVariableSignInDTO
} from "@app/hooks/api/agentVault/types";

const POLL_TIMEOUT_MS = 5 * 60 * 1000;
const POPUP_NAME = "infisical-agent-vault-oauth";
const POPUP_FEATURES = "popup,width=600,height=720";

type TOAuthAuthorizeState =
  | { status: "idle" }
  | { status: "starting" }
  | { status: "pending" }
  | { status: "authorized" }
  | { status: "failed"; message: string };

export const serverMessage = (error: unknown) => {
  if (!axios.isAxiosError<{ message?: unknown }>(error)) return null;
  const message = error.response?.data?.message;
  return typeof message === "string" ? message : null;
};

// The API asks for a missing client secret in terms of its request fields. A form asks in its own words.
export const signInStartMessage = (error: unknown) => {
  if (
    axios.isAxiosError<{ details?: { field?: unknown; required?: unknown } }>(error) &&
    error.response?.data?.details?.field === "clientSecret" &&
    error.response.data.details.required === true
  ) {
    return "Enter your OAuth app's client secret, then authorize again.";
  }
  return serverMessage(error);
};

export const useOAuthAuthorize = ({
  onAuthorized,
  onFailed
}: {
  onAuthorized: (authorization: TAgentVaultOauthAuthorization) => void;
  /** A sign-in that was started and didn't finish: refused, timed out, or never opened. Not called on cancel. */
  onFailed?: (message: string) => void;
}) => {
  const createAuthorization = useCreateAgentVaultOauthAuthorization();
  const startVariableSignIn = useStartAgentVaultOauthVariableSignIn();
  const [state, setState] = useState<TOAuthAuthorizeState>({ status: "idle" });
  const [isClientRequired, setIsClientRequired] = useState(false);
  const [redirectUri, setRedirectUri] = useState<string | null>(null);
  const [isOAuthAdvertised, setIsOAuthAdvertised] = useState(true);
  const [pendingAuthorization, setPendingAuthorization] = useState<{
    id: string;
    attempt: number;
  } | null>(null);
  const { data: authorization, error: authorizationError } = useGetAgentVaultOauthAuthorization(
    pendingAuthorization?.id ?? ""
  );

  const popupRef = useRef<Window | null>(null);
  // Bumped by every new attempt and by cancel, so a response for an older attempt is dropped.
  const attemptRef = useRef(0);
  const onAuthorizedRef = useRef(onAuthorized);
  onAuthorizedRef.current = onAuthorized;
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;

  const stop = useCallback(() => {
    attemptRef.current += 1;
    setPendingAuthorization(null);
    // Best effort: once the popup reaches a provider, Cross-Origin-Opener-Policy can sever this handle, which then
    // reads as closed and ignores close(). Checking `closed` first would skip the close every time.
    popupRef.current?.close();
    popupRef.current = null;
  }, []);

  useEffect(() => stop, [stop]);

  const fail = useCallback(
    (message: string) => {
      stop();
      setState({ status: "failed", message });
      onFailedRef.current?.(message);
    },
    [stop]
  );

  useEffect(() => {
    if (!pendingAuthorization || attemptRef.current !== pendingAuthorization.attempt) return;
    // The poll keeps going through a transient error, and the sign-in timeout still bounds it.
    if (authorizationError && isTerminalOauthAuthorizationError(authorizationError)) {
      fail(serverMessage(authorizationError) ?? "Couldn't check the authorization status.");
      return;
    }
    if (!authorization) return;
    if (authorization.status === AgentVaultOauthAuthorizationStatus.Authorized) {
      stop();
      setState({ status: "authorized" });
      onAuthorizedRef.current(authorization);
      return;
    }
    if (authorization.status === AgentVaultOauthAuthorizationStatus.Failed) {
      fail(authorization.error ?? "The server refused the authorization.");
    }
  }, [pendingAuthorization, authorization, authorizationError, fail, stop]);

  useEffect(() => {
    if (!pendingAuthorization) return undefined;
    const timeout = window.setTimeout(() => {
      if (attemptRef.current === pendingAuthorization.attempt) {
        fail("Timed out waiting for the sign-in.");
      }
    }, POLL_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [pendingAuthorization, fail]);

  // Call straight from the click handler: browsers only allow a popup opened during a user gesture,
  // so it is opened blank first and pointed at the authorize URL once the server returns it. `start` returns the
  // sign-in to open, or null after it has handled an answer that needs more from the user first.
  const begin = useCallback(
    (start: () => Promise<{ id: string; authorizeUrl: string } | null>) => {
      stop();
      const attempt = attemptRef.current;

      const popup = window.open("", POPUP_NAME, POPUP_FEATURES);
      if (!popup) {
        fail("Your browser blocked the sign-in window. Allow pop-ups for this site.");
        return;
      }
      // The authorization server, possibly an admin-entered one, gets no handle on this tab.
      popup.opener = null;
      popupRef.current = popup;
      setState({ status: "starting" });

      start()
        .then((createdAuthorization) => {
          if (attemptRef.current !== attempt) return;
          if (!createdAuthorization) {
            stop();
            setState({ status: "idle" });
            return;
          }
          popup.location.href = createdAuthorization.authorizeUrl;
          setState({ status: "pending" });
          setPendingAuthorization({ id: createdAuthorization.id, attempt });
        })
        .catch((error: unknown) => {
          if (attemptRef.current !== attempt) return;
          fail(signInStartMessage(error) ?? "Couldn't start the sign-in.");
        });
    },
    [fail, stop]
  );

  const authorize = useCallback(
    (params: TCreateAgentVaultOauthAuthorizationDTO) => {
      begin(async () => {
        const attempt = attemptRef.current;
        const {
          registrationRequired,
          oauthAdvertised,
          redirectUri: uri,
          authorization: createdAuthorization
        } = await createAuthorization.mutateAsync(params);
        if (attemptRef.current !== attempt) return null;
        if (registrationRequired || !createdAuthorization) {
          setIsClientRequired(true);
          setRedirectUri(uri);
          setIsOAuthAdvertised(oauthAdvertised);
          return null;
        }
        return createdAuthorization;
      });
    },
    [begin, createAuthorization]
  );

  // A service's own sign-in with the settings in the form, saved with the service on its next save. An answer with no
  // link says what the settings need first, and goes to onNotReady.
  const authorizeWithSettings = useCallback(
    (
      params: TCreateAgentVaultOauthAuthorizationDTO,
      onNotReady: (start: TAgentVaultOauthVariableSignInStart) => void
    ) => {
      begin(async () => {
        const attempt = attemptRef.current;
        const start = await createAuthorization.mutateAsync(params);
        if (attemptRef.current !== attempt) return null;
        setRedirectUri(start.redirectUri);
        setIsClientRequired(start.registrationRequired);
        setIsOAuthAdvertised(start.oauthAdvertised);
        if (!start.authorization) {
          onNotReady({
            authorization: null,
            registrationRequired: start.registrationRequired,
            manualSetupRequired: Boolean(start.manualSetupRequired),
            prefill: start.prefill ?? null,
            redirectUri: start.redirectUri
          });
          return null;
        }
        return start.authorization;
      });
    },
    [begin, createAuthorization]
  );

  // An OAuth variable's sign-in, which the callback writes into the variable. `prepare` runs once the window is open,
  // so it can save the variable first. An answer with no link says what the variable needs first, and goes to
  // onNotReady.
  const authorizeVariable = useCallback(
    (
      prepare: () => Promise<TStartAgentVaultOauthVariableSignInDTO>,
      onNotReady: (start: TAgentVaultOauthVariableSignInStart) => void
    ) => {
      begin(async () => {
        const attempt = attemptRef.current;
        const params = await prepare();
        if (attemptRef.current !== attempt) return null;
        const start = await startVariableSignIn.mutateAsync(params);
        if (attemptRef.current !== attempt) return null;
        setRedirectUri(start.redirectUri);
        if (!start.authorization) {
          onNotReady(start);
          return null;
        }
        return start.authorization;
      });
    },
    [begin, startVariableSignIn]
  );

  const cancel = useCallback(() => {
    stop();
    setState({ status: "idle" });
  }, [stop]);

  return {
    state,
    isClientRequired,
    isOAuthAdvertised,
    redirectUri,
    authorize,
    authorizeWithSettings,
    authorizeVariable,
    cancel
  };
};
