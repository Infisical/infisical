import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

export type TOrganizationCreatedEvent = {
  event: TelemetryEventType.OrganizationCreated;
  properties: {
    name: string;
  };
};

export type TSubOrganizationCreatedEvent = {
  event: TelemetryEventType.SubOrganizationCreated;
  properties: {
    name: string;
    parentOrgId: string;
  };
};

export type TUserLoginV2Event = {
  event: TelemetryEventType.UserLoginV2;
  properties: {
    email: string;
    channel: string;
  };
};

export type TUserOrgInvitedEvent = {
  event: TelemetryEventType.UserOrgInvitation;
  properties: {
    inviteeEmails: string[];
    projectIds?: string[];
    organizationRoleSlug?: string;
  };
};

export type TSSOConfiguredEvent = {
  event: TelemetryEventType.SSOConfigured;
  properties: {
    provider: string;
    action: "create" | "update";
    orgId?: string;
  };
};

export type TOrgMembershipRoleUpdatedEvent = {
  event: TelemetryEventType.OrgMembershipRoleUpdated;
  properties: {
    membershipId: string;
    newRole: string;
  };
};

export type TOrgMembershipDeletedEvent = {
  event: TelemetryEventType.OrgMembershipDeleted;
  properties: {
    membershipIds: string[];
  };
};

export type TGroupCreatedEvent = {
  event: TelemetryEventType.GroupCreated;
  properties: {
    groupId: string;
    name: string;
  };
};

export type TGroupUpdatedEvent = {
  event: TelemetryEventType.GroupUpdated;
  properties: {
    groupId: string;
    name: string;
  };
};

export type TGroupDeletedEvent = {
  event: TelemetryEventType.GroupDeleted;
  properties: {
    groupId: string;
    name: string;
  };
};

export type TGroupMemberAddedEvent = {
  event: TelemetryEventType.GroupMemberAdded;
  properties: {
    groupId: string;
    memberType: "user" | "identity";
  };
};

export type TGroupMemberRemovedEvent = {
  event: TelemetryEventType.GroupMemberRemoved;
  properties: {
    groupId: string;
    memberType: "user" | "identity";
  };
};

export type TEmailDomainCreatedEvent = {
  event: TelemetryEventType.EmailDomainCreated;
  properties: {
    emailDomainId: string;
    domain: string;
  };
};

export type TEmailDomainVerifiedEvent = {
  event: TelemetryEventType.EmailDomainVerified;
  properties: {
    emailDomainId: string;
    domain: string;
  };
};

export type TEmailDomainDeletedEvent = {
  event: TelemetryEventType.EmailDomainDeleted;
  properties: {
    emailDomainId: string;
    domain: string;
  };
};

export type TGitHubOrgSyncConfiguredEvent = {
  event: TelemetryEventType.GitHubOrgSyncConfigured;
  properties: {
    githubOrgName?: string;
    isActive?: boolean;
  };
};

export type TGitHubOrgSyncUpdatedEvent = {
  event: TelemetryEventType.GitHubOrgSyncUpdated;
  properties: {
    githubOrgName?: string;
    isActive?: boolean;
  };
};

export type TGitHubOrgSyncDeletedEvent = {
  event: TelemetryEventType.GitHubOrgSyncDeleted;
  properties: {
    githubOrgName?: string;
  };
};

export type TGitHubOrgSyncExecutedEvent = {
  event: TelemetryEventType.GitHubOrgSyncExecuted;
  properties: {
    totalUsers?: number;
    createdTeams?: number;
    updatedTeams?: number;
    syncDuration?: number;
  };
};

export type TOrganizationTelemetryEvent =
  | TOrganizationCreatedEvent
  | TSubOrganizationCreatedEvent
  | TUserLoginV2Event
  | TUserOrgInvitedEvent
  | TSSOConfiguredEvent
  | TOrgMembershipRoleUpdatedEvent
  | TOrgMembershipDeletedEvent
  | TGroupCreatedEvent
  | TGroupUpdatedEvent
  | TGroupDeletedEvent
  | TGroupMemberAddedEvent
  | TGroupMemberRemovedEvent
  | TEmailDomainCreatedEvent
  | TEmailDomainVerifiedEvent
  | TEmailDomainDeletedEvent
  | TGitHubOrgSyncConfiguredEvent
  | TGitHubOrgSyncUpdatedEvent
  | TGitHubOrgSyncDeletedEvent
  | TGitHubOrgSyncExecutedEvent;
