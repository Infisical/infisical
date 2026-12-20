import {
  AuditLogActor,
  EventType,
  SecretApprovalEvent,
  UserAgentType
} from "@app/domains/platform/audit-log-core/ce/module";
import type {
  AcmeAccountActor,
  AcmeProfileActor,
  AgentVaultProxyActor,
  EstAccountActor,
  GatewayActor,
  IdentityActor,
  KmipClientActor,
  KmipServerActor,
  MicrosoftAutoenrollmentAccountActor,
  PermissionDeniedEvent,
  PlatformActor,
  RelayActor,
  ScepAccountActor,
  ScimClientActor,
  SecretFolderAccessEventMetadata,
  ServiceActor,
  TAuditLogActorRecord,
  TAuditLogRequestActorRecord,
  TAuditLogCollapseSummary,
  TAuditLogEvent,
  TMfaSatisfiedBy,
  TSsoUserEmailSyncSkipReason,
  UnknownUserActor,
  UserActor,
  WebhookTriggeredEvent
} from "@app/domains/platform/audit-log-core/ce/module";

export type TCreateAuditLogDTO = {
  event: Event;
  actor:
    | UserActor
    | IdentityActor
    | ServiceActor
    | ScimClientActor
    | PlatformActor
    | UnknownUserActor
    | KmipClientActor
    | AcmeProfileActor
    | AcmeAccountActor
    | EstAccountActor
    | ScepAccountActor
    | MicrosoftAutoenrollmentAccountActor
    | GatewayActor
    | RelayActor
    | KmipServerActor
    | AgentVaultProxyActor;
  orgId?: string;
  projectId?: string;
} & BaseAuthData;

export type AuditLogInfo = Pick<TCreateAuditLogDTO, "userAgent" | "userAgentType" | "ipAddress" | "actor">;

export type TCreateCollapsedAuditLogDTO = TCreateAuditLogDTO & {
  // Same event type + same parts inside the window = repeat.
  collapseKeyParts: unknown[];
  collapseWindowSeconds?: number;
};

export type TAuditLogCollapsedFlushJobData = TCreateAuditLogDTO & {
  collapseKey: string;
  windowStart: string;
  windowEnd: string;
};

export type TRecordPermissionDeniedDTO = AuditLogInfo & {
  orgId: string;
  projectId?: string;
  metadata: Omit<PermissionDeniedEvent["metadata"], keyof TAuditLogCollapseSummary>;
};

export type TAuditLogServiceFactory = {
  createAuditLog: (data: TCreateAuditLogDTO) => Promise<void>;
  createCollapsedAuditLog: (data: TCreateCollapsedAuditLogDTO) => Promise<void>;
  recordPermissionDenied: (data: TRecordPermissionDeniedDTO) => Promise<void>;
};

interface BaseAuthData {
  ipAddress?: string;
  userAgent?: string;
  userAgentType?: UserAgentType;
}

export { EventType, SecretApprovalEvent, UserAgentType };

export const ACTOR_TYPE_TO_METADATA_ID_KEY = AuditLogActor.METADATA_ID_KEYS;
export type {
  PermissionDeniedEvent,
  SecretFolderAccessEventMetadata,
  TAuditLogCollapseSummary,
  TMfaSatisfiedBy,
  TSsoUserEmailSyncSkipReason,
  WebhookTriggeredEvent,
  AcmeAccountActor,
  AcmeProfileActor,
  AgentVaultProxyActor,
  EstAccountActor,
  GatewayActor,
  IdentityActor,
  KmipClientActor,
  KmipServerActor,
  MicrosoftAutoenrollmentAccountActor,
  PlatformActor,
  RelayActor,
  ScepAccountActor,
  ScimClientActor,
  ServiceActor,
  UnknownUserActor,
  UserActor
};
export type Actor = TAuditLogActorRecord;
export type RequestActor = TAuditLogRequestActorRecord;

export type Event = TAuditLogEvent;
