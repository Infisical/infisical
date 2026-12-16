import { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";

import { signInStartMessage } from "@app/components/agent-vault/service-sheet/useOAuthAuthorize";
import { AgentVaultOauthAuthorizationStatus } from "@app/hooks/api/agentVault/enums";
import { isTerminalOauthAuthorizationError } from "@app/hooks/api/agentVault/queries";
import type {
  TAgentVaultOauthAuthorization,
  TAgentVaultOauthVariableSignInStart,
  TCreateAgentVaultOauthAuthorizationDTO,
  TStartAgentVaultOauthVariableSignInDTO
} from "@app/hooks/api/agentVault/types";

import { useV4Adapter } from "../../data/adapters";

const POLL_TIMEOUT_MS = 5 * 60 * 1000;
const POPUP_NAME = "infisical-agent-vault-oauth";
const POPUP_FEATURES = "popup,width=600,height=720";

export type TOAuthAuthorizeState =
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

export const useOAuthAuthorize = ({
  onAuthorized,
  onFailed
}: {
  onAuthorized: (authorization: TAgentVaultOauthAuthorization) => void;
  onFailed?: (message: string) => void;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const createAuthorization = resources.useCreateOauthAuthorization();
  const startVariableSignIn = useV4Adapter("agentVaultOauthVariables").useStartSignIn();
  const [state, setState] = useState<TOAuthAuthorizeState>({ status: "idle" });
  const [isClientRequired, setIsClientRequired] = useState(false);
  const [redirectUri, setRedirectUri] = useState<string | null>(null);
  const [isOAuthAdvertised, setIsOAuthAdvertised] = useState(true);
  const [pendingAuthorization, setPendingAuthorization] = useState<{
    id: string;
    attempt: number;
  } | null>(null);
  const { data: authorization, error: authorizationError } = resources.useOauthAuthorization(
    pendingAuthorization?.id ?? ""
  );

  const popupRef = useRef<Window | null>(null);
  const attemptRef = useRef(0);
  const onAuthorizedRef = useRef(onAuthorized);
  const onFailedRef = useRef(onFailed);
  useEffect(() => {
    onAuthorizedRef.current = onAuthorized;
    onFailedRef.current = onFailed;
  });

  const stop = useCallback(() => {
    attemptRef.current += 1;
    setPendingAuthorization(null);
    // Cross-Origin-Opener-Policy can sever this handle once the popup reaches a provider, so it reads as closed
    // even while open, and checking closed first would skip every close.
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
    if (authorization.status === AgentVaultOauthAuthorizationStatus.Failed)
      fail(authorization.error ?? "The server refused the authorization.");
  }, [pendingAuthorization, authorization, authorizationError, fail, stop]);

  useEffect(() => {
    if (!pendingAuthorization) return undefined;
    const timeout = window.setTimeout(() => {
      if (attemptRef.current === pendingAuthorization.attempt)
        fail("Timed out waiting for the sign-in.");
    }, POLL_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [pendingAuthorization, fail]);

  // Browsers only allow a popup opened during a user gesture, so call this straight from the click handler: the
  // popup opens blank and is pointed at the authorize URL once the server returns it.
  const begin = useCallback(
    (start: () => Promise<{ id: string; authorizeUrl: string } | null>) => {
      stop();
      const attempt = attemptRef.current;
      const popup = window.open("", POPUP_NAME, POPUP_FEATURES);
      if (!popup) {
        fail("Your browser blocked the sign-in window. Allow pop-ups for this site.");
        return;
      }
      popup.opener = null;
      popupRef.current = popup;
      setState({ status: "starting" });

      start()
        .then((created) => {
          if (attemptRef.current !== attempt) return;
          if (!created) {
            stop();
            setState({ status: "idle" });
            return;
          }
          popup.location.href = created.authorizeUrl;
          setState({ status: "pending" });
          setPendingAuthorization({ id: created.id, attempt });
        })
        .catch((error: unknown) => {
          if (attemptRef.current !== attempt) return;
          fail(signInStartMessage(error) ?? "Couldn't start the sign-in.");
        });
    },
    [fail, stop]
  );

  const authorize = useCallback(
    (params: TCreateAgentVaultOauthAuthorizationDTO) =>
      begin(async () => {
        const attempt = attemptRef.current;
        const {
          registrationRequired,
          oauthAdvertised,
          redirectUri: uri,
          authorization: created
        } = await createAuthorization.mutateAsync(params);
        if (attemptRef.current !== attempt) return null;
        if (registrationRequired || !created) {
          setIsClientRequired(true);
          setRedirectUri(uri);
          setIsOAuthAdvertised(oauthAdvertised);
          return null;
        }
        return created;
      }),
    [begin, createAuthorization]
  );

  const authorizeWithSettings = useCallback(
    (
      params: TCreateAgentVaultOauthAuthorizationDTO,
      onNotReady: (start: TAgentVaultOauthVariableSignInStart) => void
    ) =>
      begin(async () => {
        const attempt = attemptRef.current;
        const start = await createAuthorization.mutateAsync(params);
        if (attemptRef.current !== attempt) return null;
        setRedirectUri(start.redirectUri);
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
      }),
    [begin, createAuthorization]
  );

  const authorizeVariable = useCallback(
    (
      prepare: () => Promise<TStartAgentVaultOauthVariableSignInDTO>,
      onNotReady: (start: TAgentVaultOauthVariableSignInStart) => void
    ) =>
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
      }),
    [begin, startVariableSignIn]
  );

  const cancel = useCallback(() => {
    stop();
    setState({ status: "idle" });
  }, [stop]);

  return {
    state,
    isWaiting: state.status === "starting" || state.status === "pending",
    isClientRequired,
    isOAuthAdvertised,
    redirectUri,
    authorize,
    authorizeWithSettings,
    authorizeVariable,
    cancel
  };
};
