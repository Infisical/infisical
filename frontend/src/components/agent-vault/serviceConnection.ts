import { AgentVaultCredentialType, AgentVaultOauthStatus } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";

export enum ServiceConnection {
  Connected = "connected",
  // The caller's sign-in still reaches what it was granted, so the service stays usable while it asks to reconnect.
  MissingScopes = "missing-scopes",
  NotConnected = "not-connected",
  NeedsReconnect = "needs-reconnect",
  // The shared sign-in has to be renewed by an admin, so the caller can't fix it.
  Unavailable = "unavailable"
}

export const serviceConnectionOf = (service: TAgentVaultService): ServiceConnection => {
  const { personalValues, credential } = service;
  if (personalValues) {
    const statuses = personalValues.fields.map((field) => field.oauth?.status);
    if (!personalValues.isConfigured)
      return statuses.includes(AgentVaultOauthStatus.NeedsReauthorization)
        ? ServiceConnection.NeedsReconnect
        : ServiceConnection.NotConnected;
    return statuses.includes(AgentVaultOauthStatus.NeedsAdditionalScopes)
      ? ServiceConnection.MissingScopes
      : ServiceConnection.Connected;
  }
  if (
    credential.type === AgentVaultCredentialType.OAuth &&
    (credential.status === AgentVaultOauthStatus.NeedsReauthorization ||
      credential.status === AgentVaultOauthStatus.NotConnected)
  )
    return ServiceConnection.Unavailable;
  return ServiceConnection.Connected;
};

// Why the caller's own sign-in needs renewing, in the provider's words when it gave any.
export const reconnectReasonOf = (service: TAgentVaultService) =>
  service.personalValues?.fields.find((field) => field.oauth)?.oauth?.lastError ??
  "The provider no longer accepts your sign-in. Reconnect to keep using this service.";

export const UNAVAILABLE_REASON =
  "Its shared sign-in isn't connected. Ask an admin to reconnect it.";
export const MISSING_SCOPES_REASON =
  "Your sign-in is missing permissions this service now asks for. It works for the rest until you reconnect.";

// Whose credential the proxy adds: the caller's own, the one an admin set for everyone, or none at all.
// shared is true when an admin decides how the service signs in, so the caller has nothing to do for it.
export const signedInAsOf = (service: TAgentVaultService) => {
  if (service.personalValues)
    return {
      label: "You",
      reason: "Your sessions use your own credential for this service.",
      shared: false
    };
  if (service.credential.type === AgentVaultCredentialType.Passthrough)
    return {
      label: "Your organization",
      reason:
        "An admin set this service to send requests as your agent made them, with no credential added.",
      shared: true
    };
  return {
    label: "Your organization",
    reason: "An admin set one credential that every session shares.",
    shared: true
  };
};

export const compareServiceNames = (a: TAgentVaultService, b: TAgentVaultService) =>
  a.name.localeCompare(b.name);
