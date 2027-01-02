import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { TTelemetryProjectType, TTelemetryFolderRole, TTelemetryWebhookType } from "./shared";

export type TProjectCreateEvent = {
  event: TelemetryEventType.ProjectCreated;
  properties: {
    name: string;
    orgId: string;
    projectType?: TTelemetryProjectType;
  };
};

export type TWebhookCreatedEvent = {
  event: TelemetryEventType.WebhookCreated;
  properties: {
    projectId: string;
    environment: string;
    webhookId: string;
    type: TTelemetryWebhookType;
    eventTypes?: string[];
  };
};

export type TEnvironmentCreatedEvent = {
  event: TelemetryEventType.EnvironmentCreated;
  properties: {
    projectId: string;
    environmentName: string;
    environmentSlug: string;
  };
};

export type TCustomRoleCreatedEvent = {
  event: TelemetryEventType.CustomRoleCreated;
  properties: {
    roleId: string;
    name: string;
    slug: string;
    scope: string;
  };
};

export type TCustomRoleUpdatedEvent = {
  event: TelemetryEventType.CustomRoleUpdated;
  properties: {
    roleId: string;
    name?: string;
    slug?: string;
    scope: string;
    permissionsUpdated: boolean;
  };
};

export type TCustomRoleDeletedEvent = {
  event: TelemetryEventType.CustomRoleDeleted;
  properties: {
    roleId: string;
    name: string;
    slug: string;
    scope: string;
  };
};

export type TProjectMembershipRoleUpdatedEvent = {
  event: TelemetryEventType.ProjectMembershipRoleUpdated;
  properties: {
    projectId: string;
    userId: string;
    roles: string[];
  };
};

export type TProjectMembershipCreatedEvent = {
  event: TelemetryEventType.ProjectMembershipCreated;
  properties: {
    projectId: string;
    userIds: string[];
    roles: string[];
  };
};

export type TProjectMembershipDeletedEvent = {
  event: TelemetryEventType.ProjectMembershipDeleted;
  properties: {
    projectId: string;
    userIds: string[];
  };
};

export type TFolderAccessGrantEvent = {
  event:
    | TelemetryEventType.FolderAccessGrantCreated
    | TelemetryEventType.FolderAccessGrantUpdated
    | TelemetryEventType.FolderAccessGrantDeleted;
  properties: {
    projectId: string;
    actorType: "user" | "identity";
    permission: TTelemetryFolderRole;
    isTemporary: boolean;
    isPermissionRecursive: boolean;
  };
};

export type TGroupAddedToProjectEvent = {
  event: TelemetryEventType.GroupAddedToProject;
  properties: {
    groupId: string;
    projectId: string;
  };
};

export type TProjectTemplateCreatedEvent = {
  event: TelemetryEventType.ProjectTemplateCreated;
  properties: {
    templateId: string;
    name: string;
  };
};

export type TProjectTemplateUpdatedEvent = {
  event: TelemetryEventType.ProjectTemplateUpdated;
  properties: {
    templateId: string;
    name: string;
  };
};

export type TProjectTemplateDeletedEvent = {
  event: TelemetryEventType.ProjectTemplateDeleted;
  properties: {
    templateId: string;
    name: string;
  };
};

export type TProjectTemplateAppliedEvent = {
  event: TelemetryEventType.ProjectTemplateApplied;
  properties: {
    templateId: string;
    projectId: string;
  };
};

export type TWebhookUpdatedEvent = {
  event: TelemetryEventType.WebhookUpdated;
  properties: {
    projectId: string;
    webhookId: string;
  };
};

export type TWebhookDeletedEvent = {
  event: TelemetryEventType.WebhookDeleted;
  properties: {
    projectId: string;
    webhookId: string;
  };
};

export type TEnvironmentUpdatedEvent = {
  event: TelemetryEventType.EnvironmentUpdated;
  properties: {
    projectId: string;
    environmentId: string;
  };
};

export type TEnvironmentDeletedEvent = {
  event: TelemetryEventType.EnvironmentDeleted;
  properties: {
    projectId: string;
    environmentId: string;
  };
};

export type TProjectTelemetryEvent =
  | TProjectCreateEvent
  | TWebhookCreatedEvent
  | TEnvironmentCreatedEvent
  | TCustomRoleCreatedEvent
  | TCustomRoleUpdatedEvent
  | TCustomRoleDeletedEvent
  | TProjectMembershipRoleUpdatedEvent
  | TProjectMembershipCreatedEvent
  | TProjectMembershipDeletedEvent
  | TFolderAccessGrantEvent
  | TGroupAddedToProjectEvent
  | TProjectTemplateCreatedEvent
  | TProjectTemplateUpdatedEvent
  | TProjectTemplateDeletedEvent
  | TProjectTemplateAppliedEvent
  | TWebhookUpdatedEvent
  | TWebhookDeletedEvent
  | TEnvironmentUpdatedEvent
  | TEnvironmentDeletedEvent;
