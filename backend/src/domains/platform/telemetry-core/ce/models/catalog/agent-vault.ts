import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type {
  TTelemetryAgentVaultCredentialType,
  TTelemetryAgentVaultMemberType,
  TTelemetryAgentVaultServiceType,
  TTelemetryAgentVaultTrafficPolicy,
  TTelemetryObjectStorageType
} from "./shared";

type TAgentVaultEventBase = {
  orgId: string;
  channel: string;
  actorType: string;
};

export type TAgentVaultAccessBundleCreatedEvent = {
  event: TelemetryEventType.AgentVaultAccessBundleCreated;
  properties: TAgentVaultEventBase & { accessBundleId: string };
};

export type TAgentVaultAccessBundleUpdatedEvent = {
  event: TelemetryEventType.AgentVaultAccessBundleUpdated;
  properties: TAgentVaultEventBase & { accessBundleId: string };
};

export type TAgentVaultAccessBundleDeletedEvent = {
  event: TelemetryEventType.AgentVaultAccessBundleDeleted;
  properties: TAgentVaultEventBase & { accessBundleId: string };
};

export type TAgentVaultServiceCreatedEvent = {
  event: TelemetryEventType.AgentVaultServiceCreated;
  properties: TAgentVaultEventBase & {
    // The access bundles it was added to in the same request.
    accessBundleCount: number;
    serviceId: string;
    serviceType: TTelemetryAgentVaultServiceType;
    credentialType: TTelemetryAgentVaultCredentialType;
    hostPatternCount: number;
    allowedMethodCount: number;
    allowedPathPrefixCount: number;
    allowedToolCount: number;
    customHeaderCount: number;
    substitutionCount: number;
    variableReferenceCount: number;
  };
};

export type TAgentVaultServiceUpdatedEvent = {
  event: TelemetryEventType.AgentVaultServiceUpdated;
  properties: TAgentVaultEventBase & {
    serviceId: string;
    serviceType: TTelemetryAgentVaultServiceType;
    credentialType: TTelemetryAgentVaultCredentialType;
    hostPatternCount: number;
    allowedMethodCount: number;
    allowedPathPrefixCount: number;
    allowedToolCount: number;
    customHeaderCount: number;
    substitutionCount: number;
    variableReferenceCount: number;
  };
};

export type TAgentVaultServiceDeletedEvent = {
  event: TelemetryEventType.AgentVaultServiceDeleted;
  properties: TAgentVaultEventBase & { serviceId: string };
};

export type TAgentVaultVariableCreatedEvent = {
  event: TelemetryEventType.AgentVaultVariableCreated;
  // type: text or oauth.
  properties: TAgentVaultEventBase & { variableId: string; scope: string; type: string };
};

// Backend-owned: an OAuth variable that got tokens. method: sign-in, reconnect or import.
export type TAgentVaultOauthVariableConnectedEvent = {
  event: TelemetryEventType.AgentVaultOauthVariableConnected;
  properties: TAgentVaultEventBase & { variableId: string; method: string };
};

// Backend-owned: a machine identity's request to a variables route that succeeded. Finds the scripts that still read
// or write variables before they are removed. operation: the route's operationId.
export type TAgentVaultVariableApiCalledEvent = {
  event: TelemetryEventType.AgentVaultVariableApiCalled;
  properties: TAgentVaultEventBase & { operation: string };
};

// Backend-owned: a text or personal variable create refused because its project has no text variables.
export type TAgentVaultVariableCreateRefusedEvent = {
  event: TelemetryEventType.AgentVaultVariableCreateRefused;
  properties: TAgentVaultEventBase & { scope: string };
};

export type TAgentVaultVariableUpdatedEvent = {
  event: TelemetryEventType.AgentVaultVariableUpdated;
  properties: TAgentVaultEventBase & {
    variableId: string;
    scope: string;
    keyChanged: boolean;
    valueReplaced: boolean;
    usedByServiceCount: number;
  };
};

export type TAgentVaultVariableDeletedEvent = {
  event: TelemetryEventType.AgentVaultVariableDeleted;
  properties: TAgentVaultEventBase & { variableId: string; scope: string };
};

// sizeBucket keeps the size a breakdown.
type TAgentVaultSkillContentProperties = {
  skillId: string;
  fileCount: number;
  sizeBucket: string;
};

export type TAgentVaultSkillCreatedEvent = {
  event: TelemetryEventType.AgentVaultSkillCreated;
  properties: TAgentVaultEventBase & TAgentVaultSkillContentProperties;
};

export type TAgentVaultSkillVersionPublishedEvent = {
  event: TelemetryEventType.AgentVaultSkillVersionPublished;
  properties: TAgentVaultEventBase & TAgentVaultSkillContentProperties & { version: number; isRestore: boolean };
};

export type TAgentVaultSkillDeletedEvent = {
  event: TelemetryEventType.AgentVaultSkillDeleted;
  properties: TAgentVaultEventBase & { skillId: string; removedBundleCount: number };
};

export type TAgentVaultAccessBundleSkillAddedEvent = {
  event: TelemetryEventType.AgentVaultAccessBundleSkillAdded;
  properties: TAgentVaultEventBase & { skillId: string; accessBundleId: string };
};

export type TAgentVaultAccessBundleSkillRemovedEvent = {
  event: TelemetryEventType.AgentVaultAccessBundleSkillRemoved;
  properties: TAgentVaultEventBase & { skillId: string; accessBundleId: string };
};

export type TAgentVaultAccessBundleServiceAddedEvent = {
  event: TelemetryEventType.AgentVaultAccessBundleServiceAdded;
  properties: TAgentVaultEventBase & { serviceId: string; accessBundleId: string; serviceType: string };
};

export type TAgentVaultAccessBundleServiceRemovedEvent = {
  event: TelemetryEventType.AgentVaultAccessBundleServiceRemoved;
  properties: TAgentVaultEventBase & { serviceId: string; accessBundleId: string; serviceType: string };
};

// Fired once per agent start by the route the CLI calls with a session token, which has no request actor.
export type TAgentVaultSkillsDeliveredEvent = {
  event: TelemetryEventType.AgentVaultSkillsDelivered;
  properties: {
    orgId: string;
    channel: string;
    actorType: string;
    skillCount: number;
  };
};

export type TAgentVaultAccessBundleMemberAddedEvent = {
  event: TelemetryEventType.AgentVaultAccessBundleMemberAdded;
  properties: TAgentVaultEventBase & { accessBundleId: string; memberType: TTelemetryAgentVaultMemberType };
};

export type TAgentVaultAccessBundleMemberRemovedEvent = {
  event: TelemetryEventType.AgentVaultAccessBundleMemberRemoved;
  properties: TAgentVaultEventBase & { accessBundleId: string; memberType: TTelemetryAgentVaultMemberType };
};

// A grant of one service or skill, outside an access bundle. Weighed against the bundle member events to see which
// way teams grant access.
export type TAgentVaultServiceMemberAddedEvent = {
  event: TelemetryEventType.AgentVaultServiceMemberAdded;
  properties: TAgentVaultEventBase & { serviceId: string; memberType: TTelemetryAgentVaultMemberType };
};

export type TAgentVaultServiceMemberRemovedEvent = {
  event: TelemetryEventType.AgentVaultServiceMemberRemoved;
  properties: TAgentVaultEventBase & { serviceId: string; memberType: TTelemetryAgentVaultMemberType };
};

export type TAgentVaultSkillMemberAddedEvent = {
  event: TelemetryEventType.AgentVaultSkillMemberAdded;
  properties: TAgentVaultEventBase & { skillId: string; memberType: TTelemetryAgentVaultMemberType };
};

export type TAgentVaultSkillMemberRemovedEvent = {
  event: TelemetryEventType.AgentVaultSkillMemberRemoved;
  properties: TAgentVaultEventBase & { skillId: string; memberType: TTelemetryAgentVaultMemberType };
};

export type TAgentVaultSessionCreatedEvent = {
  event: TelemetryEventType.AgentVaultSessionCreated;
  properties: TAgentVaultEventBase & {
    sessionId: string;
    // Null for a session started without an access bundle.
    accessBundleId: string | null;
    inlineServiceCount: number;
    namedServiceCount: number;
    inlineSkillCount: number;
    namedSkillCount: number;
    // How many metadata entries the session was created with. Never the keys or values.
    metadataCount: number;
    ttlSeconds: number | null;
    isOnBehalfOfUser: boolean;
    // "token" when minted, "app" when an app signed in through an MCP gateway.
    source: string;
    // For an "app" session, the recognised app ("claude", "chatgpt", ...) or "other". Null when minted.
    clientKey: string | null;
    // For an "app" session, how its MCP gateway is hosted: "managed" or "self-hosted".
    hosting?: string;
  };
};

export type TAgentVaultSessionRevokedEvent = {
  event: TelemetryEventType.AgentVaultSessionRevoked;
  properties: TAgentVaultEventBase & { sessionId: string };
};

export type TAgentVaultSessionLogSettingsUpdatedEvent = {
  event: TelemetryEventType.AgentVaultSessionLogSettingsUpdated;
  properties: TAgentVaultEventBase & {
    enabled: boolean;
    // Null when session logs are turned off.
    storageType: TTelemetryObjectStorageType | null;
  };
};

export type TAgentVaultProxyRegisteredEvent = {
  event: TelemetryEventType.AgentVaultProxyRegistered;
  properties: TAgentVaultEventBase & {
    proxyId: string;
    trafficPolicy: TTelemetryAgentVaultTrafficPolicy;
    allowedHostCount: number;
  };
};

export type TAgentVaultProxyUpdatedEvent = {
  event: TelemetryEventType.AgentVaultProxyUpdated;
  properties: TAgentVaultEventBase & {
    proxyId: string;
    trafficPolicy: TTelemetryAgentVaultTrafficPolicy;
    allowedHostCount: number;
  };
};

export type TAgentVaultProxyDeletedEvent = {
  event: TelemetryEventType.AgentVaultProxyDeleted;
  properties: TAgentVaultEventBase & { proxyId: string };
};

export type TAgentVaultProxyAccessRevokedEvent = {
  event: TelemetryEventType.AgentVaultProxyAccessRevoked;
  properties: TAgentVaultEventBase & { proxyId: string };
};

export type TAgentVaultProxyTokenRotatedEvent = {
  event: TelemetryEventType.AgentVaultProxyTokenRotated;
  properties: TAgentVaultEventBase & { proxyId: string };
};

export type TAgentVaultMcpGatewayCreatedEvent = {
  event: TelemetryEventType.AgentVaultMcpGatewayCreated;
  properties: TAgentVaultEventBase & { mcpGatewayId: string };
};

export type TAgentVaultMcpGatewayUpdatedEvent = {
  event: TelemetryEventType.AgentVaultMcpGatewayUpdated;
  properties: TAgentVaultEventBase & { mcpGatewayId: string; publicUrlChanged: boolean; enabled?: boolean };
};

export type TAgentVaultMcpGatewayDeletedEvent = {
  event: TelemetryEventType.AgentVaultMcpGatewayDeleted;
  properties: TAgentVaultEventBase & { mcpGatewayId: string };
};

export type TAgentVaultMcpGatewayAccessRevokedEvent = {
  event: TelemetryEventType.AgentVaultMcpGatewayAccessRevoked;
  properties: TAgentVaultEventBase & { mcpGatewayId: string };
};

export type TAgentVaultMcpGatewayTokenRotatedEvent = {
  event: TelemetryEventType.AgentVaultMcpGatewayTokenRotated;
  properties: TAgentVaultEventBase & { mcpGatewayId: string };
};

// Sent per upload link a proxy is given, and aggregated, so bytes and records sum per org.
// records is the proxy's own count, unchecked, and missing from CLIs that don't send it. The per-decision counts
// (brokered, passthrough, blocked, error) are sent only when they add up to records, so ratios divide by their sum.
export type TAgentVaultSessionLogChunkAcceptedEvent = {
  event: TelemetryEventType.AgentVaultSessionLogChunkAccepted;
  properties: {
    orgId: string;
    storageType: TTelemetryObjectStorageType;
    bytes: number;
    records?: number;
    brokered?: number;
    passthrough?: number;
    blocked?: number;
    error?: number;
  };
};

// How an MCP gateway is hosted, and the app a session came from: a key Infisical recognises, "other", or "unknown"
// where the gateway reports a total for every app. Fixed values only: never a tool or service name, URL or content.
type TAgentVaultMcpUsageProperties = {
  orgId: string;
  hosting: "managed" | "self-hosted";
  clientKey: string;
};

export type TAgentVaultMcpToolCalledEvent = {
  event: TelemetryEventType.AgentVaultMcpToolCalled;
  properties: TAgentVaultMcpUsageProperties & { calls: number };
};

export type TAgentVaultProxyRequestsBrokeredEvent = {
  event: TelemetryEventType.AgentVaultProxyRequestsBrokered;
  properties: { orgId: string; requests: number };
};

export type TAgentVaultMcpSessionActiveEvent = {
  event: TelemetryEventType.AgentVaultMcpSessionActive;
  properties: TAgentVaultMcpUsageProperties;
};

type TAgentVaultFreeUsageThresholdProperties = {
  // The root org, whose count sub-orgs share.
  orgId: string;
  // YYYY-MM, UTC.
  month: string;
  limit: number;
  threshold: "warning" | "limit";
};

export type TAgentVaultFreeUsageWarningReachedEvent = {
  event: TelemetryEventType.AgentVaultFreeUsageWarningReached;
  properties: TAgentVaultFreeUsageThresholdProperties;
};

export type TAgentVaultFreeLimitReachedEvent = {
  event: TelemetryEventType.AgentVaultFreeLimitReached;
  properties: TAgentVaultFreeUsageThresholdProperties;
};

export type TAgentVaultProductMemberAddedEvent = {
  event: TelemetryEventType.AgentVaultProductMemberAdded;
  properties: TAgentVaultEventBase & { memberType: TTelemetryAgentVaultMemberType; role: string };
};

export type TAgentVaultProductMemberUpdatedEvent = {
  event: TelemetryEventType.AgentVaultProductMemberUpdated;
  properties: TAgentVaultEventBase & { memberType: TTelemetryAgentVaultMemberType; role: string };
};

export type TAgentVaultProductMemberRemovedEvent = {
  event: TelemetryEventType.AgentVaultProductMemberRemoved;
  properties: TAgentVaultEventBase & { memberType: TTelemetryAgentVaultMemberType };
};

// Counts only: a delegation's users and groups are never sent.
export type TAgentVaultDelegationSetEvent = {
  event: TelemetryEventType.AgentVaultDelegationSet;
  properties: TAgentVaultEventBase & { scope: string; userCount: number; groupCount: number };
};

export type TAgentVaultDelegationDeletedEvent = {
  event: TelemetryEventType.AgentVaultDelegationDeleted;
  properties: TAgentVaultEventBase & { scope: string; userCount: number; groupCount: number };
};

export type TAgentVaultTelemetryEvent =
  | TAgentVaultAccessBundleCreatedEvent
  | TAgentVaultAccessBundleUpdatedEvent
  | TAgentVaultAccessBundleDeletedEvent
  | TAgentVaultServiceCreatedEvent
  | TAgentVaultServiceUpdatedEvent
  | TAgentVaultServiceDeletedEvent
  | TAgentVaultVariableCreatedEvent
  | TAgentVaultVariableUpdatedEvent
  | TAgentVaultVariableDeletedEvent
  | TAgentVaultOauthVariableConnectedEvent
  | TAgentVaultVariableApiCalledEvent
  | TAgentVaultVariableCreateRefusedEvent
  | TAgentVaultSkillCreatedEvent
  | TAgentVaultSkillVersionPublishedEvent
  | TAgentVaultSkillDeletedEvent
  | TAgentVaultAccessBundleSkillAddedEvent
  | TAgentVaultAccessBundleSkillRemovedEvent
  | TAgentVaultAccessBundleServiceAddedEvent
  | TAgentVaultAccessBundleServiceRemovedEvent
  | TAgentVaultSkillsDeliveredEvent
  | TAgentVaultAccessBundleMemberAddedEvent
  | TAgentVaultServiceMemberAddedEvent
  | TAgentVaultServiceMemberRemovedEvent
  | TAgentVaultSkillMemberAddedEvent
  | TAgentVaultSkillMemberRemovedEvent
  | TAgentVaultAccessBundleMemberRemovedEvent
  | TAgentVaultSessionCreatedEvent
  | TAgentVaultSessionRevokedEvent
  | TAgentVaultSessionLogSettingsUpdatedEvent
  | TAgentVaultProxyRegisteredEvent
  | TAgentVaultProxyUpdatedEvent
  | TAgentVaultProxyDeletedEvent
  | TAgentVaultProxyAccessRevokedEvent
  | TAgentVaultProxyTokenRotatedEvent
  | TAgentVaultMcpGatewayCreatedEvent
  | TAgentVaultMcpGatewayUpdatedEvent
  | TAgentVaultMcpGatewayDeletedEvent
  | TAgentVaultMcpGatewayAccessRevokedEvent
  | TAgentVaultMcpGatewayTokenRotatedEvent
  | TAgentVaultSessionLogChunkAcceptedEvent
  | TAgentVaultMcpToolCalledEvent
  | TAgentVaultProxyRequestsBrokeredEvent
  | TAgentVaultMcpSessionActiveEvent
  | TAgentVaultProductMemberAddedEvent
  | TAgentVaultProductMemberUpdatedEvent
  | TAgentVaultProductMemberRemovedEvent
  | TAgentVaultDelegationSetEvent
  | TAgentVaultDelegationDeletedEvent
  | TAgentVaultFreeUsageWarningReachedEvent
  | TAgentVaultFreeLimitReachedEvent;

export type TAgentVaultActorTelemetryEvent = Exclude<
  TAgentVaultTelemetryEvent,
  | TAgentVaultSessionLogChunkAcceptedEvent
  | TAgentVaultSkillsDeliveredEvent
  | TAgentVaultMcpToolCalledEvent
  | TAgentVaultProxyRequestsBrokeredEvent
  | TAgentVaultMcpSessionActiveEvent
>;
