import {
  displayHostPattern,
  storedMemberFields
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import {
  AgentVaultCredentialType,
  AgentVaultOauthStatus,
  AgentVaultServiceType
} from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { nativeTargetText } from "./nativeServiceMeta";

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
// Names the scopes the service asked for that the caller's sign-in doesn't grant, when the API reports them.
export const missingScopesReasonOf = (service: TAgentVaultService) => {
  const oauth = service.personalValues?.fields.find((field) => field.oauth)?.oauth;
  const missing = oauth
    ? oauth.requiredScopes.filter((scope) => !oauth.grantedScopes.includes(scope))
    : [];
  const asked = missing.length
    ? `This service asked for ${missing.join(", ")}, which your sign-in doesn't grant.`
    : "Your sign-in is missing permissions this service asked for.";
  return `${asked} It still works for everything else. Reconnect to approve ${missing.length === 1 ? "it" : "them"}.`;
};

// Whose credential the proxy adds: the caller's own, the one an admin set for everyone, or none at all.
// shared is true when an admin decides how the service signs in, so the caller has nothing to do for it.
export const signedInAsOf = (service: TAgentVaultService) => {
  if (service.personalValues)
    return {
      label: "Your own",
      reason: "Your sessions use your own credential for this service.",
      shared: false
    };
  if (service.credential.type === AgentVaultCredentialType.Passthrough)
    return {
      label: "None",
      reason: "Requests go out as your agent made them, with no credential added.",
      shared: true
    };
  return {
    label: "Admin-managed",
    reason:
      "An admin set one credential that every session shares. Ask an admin if it stops working.",
    shared: true
  };
};

// The credential an admin manages for everyone, by whether it works. A service whose credential each member
// connects, or that adds none, has nothing for an admin to keep connected.
export enum OrgConnection {
  Connected = "connected",
  MissingScopes = "missing-scopes",
  NeedsReauthorization = "needs-reauthorization",
  NotConnected = "not-connected",
  EachMember = "each-member",
  Passthrough = "passthrough"
}

export const ORG_CONNECTION_LABELS: Record<OrgConnection, string> = {
  [OrgConnection.Connected]: "Connected",
  [OrgConnection.MissingScopes]: "Missing scopes",
  [OrgConnection.NeedsReauthorization]: "Needs reauthorization",
  [OrgConnection.NotConnected]: "Not connected",
  [OrgConnection.EachMember]: "Each member's own",
  [OrgConnection.Passthrough]: "Pass-through"
};

export const orgConnectionOf = (service: TAgentVaultService): OrgConnection => {
  const { credential } = service;
  if (credential.type === AgentVaultCredentialType.Passthrough) return OrgConnection.Passthrough;
  if (storedMemberFields(service).length > 0) return OrgConnection.EachMember;
  if (credential.type !== AgentVaultCredentialType.OAuth) return OrgConnection.Connected;
  if (credential.status === AgentVaultOauthStatus.NeedsReauthorization)
    return OrgConnection.NeedsReauthorization;
  if (credential.status === AgentVaultOauthStatus.NeedsAdditionalScopes)
    return OrgConnection.MissingScopes;
  if (credential.status === AgentVaultOauthStatus.NotConnected) return OrgConnection.NotConnected;
  return OrgConnection.Connected;
};

// What an admin does about a connection, or what it means when there's nothing to do.
export const orgConnectionReasonOf = (service: TAgentVaultService, connection: OrgConnection) => {
  if (connection === OrgConnection.EachMember)
    return "Each member connects their own credential from their Services page.";
  if (connection === OrgConnection.Passthrough)
    return "Requests go out as the agent made them, with no credential added.";
  const { credential } = service;
  if (connection === OrgConnection.Connected || credential.type !== AgentVaultCredentialType.OAuth)
    return undefined;
  if (credential.source === "variable") {
    // The API leaves the variable out for whoever can't read variables, who can't authorize it either.
    if (!credential.variable)
      return connection === OrgConnection.NotConnected
        ? "Uses an OAuth variable that isn't authorized yet. Ask someone who can manage variables to authorize it."
        : "Uses an OAuth variable that needs authorizing again. Ask someone who can manage variables to authorize it.";
    return connection === OrgConnection.NotConnected
      ? `Uses the ${credential.variable.key} variable, which isn't authorized yet. Authorize it on the Variables page.`
      : `Uses the ${credential.variable.key} variable. Authorize it again on the Variables page.`;
  }
  if (connection === OrgConnection.NotConnected)
    return "No one has signed in for the organization yet. Edit the service to sign in.";
  if (connection === OrgConnection.MissingScopes)
    return "The organization's sign-in is missing permissions this service asked for. It works for the rest until someone edits the service and signs in again.";
  return (
    credential.lastError ??
    "The provider no longer accepts the organization's sign-in. Edit the service to sign in again."
  );
};

// Where a service sends requests, short enough to follow its name on the same line.
export const serviceTargetText = (service: TAgentVaultService) => {
  if (service.type === AgentVaultServiceType.Mcp)
    return service.serverUrl.replace(/^https:\/\//i, "");
  if (service.type === AgentVaultServiceType.Http) return displayHostPattern(service.hostPattern);
  return nativeTargetText(service);
};

export const compareServiceNames = (a: TAgentVaultService, b: TAgentVaultService) =>
  a.name.localeCompare(b.name);

// An admin can fix a shared sign-in themselves, so they get how; anyone else is told to ask one.
export const unavailableReasonOf = (service: TAgentVaultService, canManage: boolean) =>
  (canManage && orgConnectionReasonOf(service, orgConnectionOf(service))) || UNAVAILABLE_REASON;

// Whether the caller has saved a connection, working or not, so there is one to manage or disconnect.
export const hasOwnConnection = (service: TAgentVaultService) =>
  Boolean(service.personalValues) &&
  serviceConnectionOf(service) !== ServiceConnection.NotConnected;
