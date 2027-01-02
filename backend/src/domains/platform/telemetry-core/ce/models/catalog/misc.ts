import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

export type TAdminInitEvent = {
  event: TelemetryEventType.AdminInit;
  properties: {
    username: string;
    email: string;
    firstName: string;
    lastName: string;
  };
};

export type TTelemetryInstanceStatsEvent = {
  event: TelemetryEventType.TelemetryInstanceStats;
  properties: {
    users: number;
    identities: number;
    projects: number;
    secrets: number;
    organizations: number;
    organizationNames: string[];
    numberOfSecretOperationsMade: number;
    numberOfSecretProcessed: number;
    environments: number;
    secretSyncs: number;
    appConnections: number;
    integrations: number;
    certificateAuthorities: number;
    certificates: number;
    certificatePolicies: number;
    certificateProfiles: number;
    pkiApplications: number;
    pkiSyncs: number;
    pkiSigners: number;
    pkiDiscoveryConfigs: number;
    pkiAlerts: number;
    pkiEnrollmentMethods: number;
    pkiEnrollmentMethodBreakdown: Record<string, number>;
    pkiSyncBreakdown: Record<string, number>;
    dynamicSecrets: number;
    identityAuthMethods: number;
    identityAuthMethodBreakdown: Record<string, number>;
    groups: number;
    secretApprovalPolicies: number;
    activeGateways: number;
    samlConfigs: number;
    oidcConfigs: number;
    ldapConfigs: number;
    scimTokens: number;
    auditLogStreams: number;
    secretRotations: number;
    webhooks: number;
    customProjectRoles: number;
    customOrgRoles: number;
    kmipClients: number;
    pamResources: number;
    pamAccounts: number;
    pamAccountTypeBreakdown: Record<string, number>;
    accessApprovalPolicies: number;
    honeyTokens: number;
    proxiedServices: number;
    proxiedServicesUsedLast7Days: number;
    agentVaultProxies: number;
    activeAgentVaultProxies: number;
    agentVaultMcpGateways: number;
    activeAgentVaultMcpGateways: number;
    enabledManagedAgentVaultMcpGateways: number;
    agentVaultAccessBundles: number;
    agentVaultServices: number;
    integrationBreakdown: Record<string, number>;
    projectTypeBreakdown: Record<string, number>;
    secretSyncBreakdown: Record<string, number>;
    organizationBreakdown: { orgId: string; name: string; users: number; projects: number }[];
    infisicalVersion?: string;
  };
};

export type TInvalidateCacheEvent = {
  event: TelemetryEventType.InvalidateCache;
  properties: {
    userAgent?: string;
  };
};

export type TNotificationUpdatedEvent = {
  event: TelemetryEventType.NotificationUpdated;
  properties: {
    notificationId: string;
    isRead?: boolean;
  };
};

export type TExternalMigrationCreatedEvent = {
  event: TelemetryEventType.ExternalMigrationCreated;
  properties: {
    sourcePlatform: string;
  };
};

export type TMiscTelemetryEvent =
  | TAdminInitEvent
  | TTelemetryInstanceStatsEvent
  | TInvalidateCacheEvent
  | TNotificationUpdatedEvent
  | TExternalMigrationCreatedEvent;
