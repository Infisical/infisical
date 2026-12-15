import { useRef, useState } from "react";

import { createNotification } from "@app/components/notifications";
import {
  AgentVaultCredentialType,
  AgentVaultServiceType,
  useConnectAgentVaultPersonalOauth
} from "@app/hooks/api/agentVault";
import { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { oauthProviderHostOf, serverUrlOf } from "./service-sheet/serviceSchema";
import { useOAuthAuthorize } from "./service-sheet/useOAuthAuthorize";

// Signs the caller in to a service that leaves its OAuth sign-in to each member and saves the account as their
// connection, so a page can start it straight from a button. One sign-in runs at a time: starting another replaces it.
export const usePersonalOAuthSignIn = (projectId: string) => {
  const connectOauth = useConnectAgentVaultPersonalOauth(projectId);
  const [serviceId, setServiceId] = useState<string | null>(null);
  // The sign-in finishes after a render or more, so its save reads the service it started for, not a stale closure.
  const serviceRef = useRef<TAgentVaultService | null>(null);

  const save = async (authorizationId: string) => {
    const service = serviceRef.current;
    if (!service) return;
    await connectOauth.mutateAsync({
      serviceId: service.id,
      credentialType: AgentVaultCredentialType.OAuth,
      authorizationId
    });
    createNotification({
      text: `Connected your ${oauthProviderHostOf(service)} account for ${service.name}`,
      type: "success"
    });
  };
  const { state, authorize, cancel } = useOAuthAuthorize({
    // A refused save is reported by the request's error toast.
    onAuthorized: (authorization) => {
      save(authorization.id).catch(() => undefined);
    },
    onFailed: (message) => {
      const service = serviceRef.current;
      if (!service) return;
      createNotification({
        title: `Couldn't connect your account for ${service.name}`,
        text: message,
        type: "error"
      });
    }
  });
  const isWaiting = state.status === "starting" || state.status === "pending";

  // Call straight from the click handler, so the browser lets the sign-in window open.
  const signIn = (service: TAgentVaultService) => {
    serviceRef.current = service;
    setServiceId(service.id);
    authorize({
      projectId,
      // An HTTP service's sign-in goes to the provider its settings name, so it sends no server URL.
      ...(service.type === AgentVaultServiceType.Mcp
        ? { serverUrl: serverUrlOf(service) ?? "" }
        : {}),
      serviceId: service.id,
      personal: true
    });
  };

  return {
    isSaving: connectOauth.isPending,
    // The service whose sign-in is open or saving.
    activeServiceId: isWaiting || connectOauth.isPending ? serviceId : null,
    signIn,
    cancel
  };
};
