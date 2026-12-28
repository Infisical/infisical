export enum WorkflowIntegrationPlatform {
  SLACK = "slack",
  MICROSOFT_TEAMS = "microsoft-teams"
}

export type WorkflowIntegration = {
  id: string;
  slug: string;
  description: string;
  status: WorkflowIntegrationStatus;
  integration: WorkflowIntegrationPlatform;
};

export type MicrosoftTeamsIntegrationTeam = {
  teamId: string;
  teamName: string;
  channels: {
    channelId: string;
    channelName: string;
  }[];
};

export enum SlackSlashCommandReadiness {
  Ready = "ready",
  NeedsReconnect = "needs-reconnect",
  InstanceNotConfigured = "instance-not-configured"
}

export type SlackIntegration = {
  id: string;
  slug: string;
  description: string;
  teamName: string;
  slashCommandsEnabled: boolean;
  slashCommandsReadiness: SlackSlashCommandReadiness;
};

export enum WorkflowIntegrationStatus {
  Pending = "pending",
  Installed = "installed"
}

export type MicrosoftTeamsIntegration = {
  id: string;
  slug: string;
  description: string;
  tenantId: string;
};

export type SlackIntegrationChannel = {
  id: string;
  name: string;
  isArchived?: boolean;
};

export type TUpdateSlackIntegrationDTO = {
  id: string;
  orgId: string;
  slug?: string;
  description?: string;
  slashCommandsEnabled?: boolean;
};

export type TUpdateMicrosoftTeamsIntegrationDTO = {
  id: string;
  orgId: string;
  slug?: string;
  description?: string;
};

export type TCreateMicrosoftTeamsIntegrationDTO = {
  code: string;
  tenantId: string;
  slug: string;
  description?: string;
  redirectUri: string;
  orgId: string;
};

export type TDeleteSlackIntegrationDTO = {
  id: string;
  orgId: string;
};

export type TDeleteMicrosoftTeamsIntegrationDTO = {
  id: string;
  orgId: string;
};

export type ProjectWorkflowIntegrationConfig =
  | {
      id: string;
      integration: WorkflowIntegrationPlatform.SLACK;
      integrationId: string;
      isAccessRequestNotificationEnabled: boolean;
      accessRequestChannels: string;
      isSecretRequestNotificationEnabled: boolean;
      secretRequestChannels: string;
      isSecretSyncErrorNotificationEnabled: boolean;
      secretSyncErrorChannels: string;
    }
  | {
      id: string;
      integration: WorkflowIntegrationPlatform.MICROSOFT_TEAMS;
      integrationId: string;
      isAccessRequestNotificationEnabled: boolean;
      isSecretRequestNotificationEnabled: boolean;
      accessRequestChannels: {
        teamId: string;
        channelIds: string[];
      };
      secretRequestChannels: {
        teamId: string;
        channelIds: string[];
      };
    };

export type TUpdateProjectWorkflowIntegrationConfigDTO =
  | {
      integration: WorkflowIntegrationPlatform.SLACK;
      projectId: string;
      integrationId: string;
      isAccessRequestNotificationEnabled: boolean;
      accessRequestChannels: string;
      isSecretRequestNotificationEnabled: boolean;
      secretRequestChannels: string;
      isSecretSyncErrorNotificationEnabled: boolean;
      secretSyncErrorChannels: string;
    }
  | {
      integration: WorkflowIntegrationPlatform.MICROSOFT_TEAMS;
      projectId: string;
      integrationId: string;
      isAccessRequestNotificationEnabled: boolean;
      isSecretRequestNotificationEnabled: boolean;
      accessRequestChannels?: {
        teamId: string;
        channelIds: string[];
      };
      secretRequestChannels?: {
        teamId: string;
        channelIds: string[];
      };
    };
export type TDeleteProjectWorkflowIntegrationDTO = {
  projectId: string;
  integration: WorkflowIntegrationPlatform;
  integrationId: string;
};

export type TCheckMicrosoftTeamsIntegrationInstallationStatusDTO = {
  workflowIntegrationId: string;
  orgId: string;
};
