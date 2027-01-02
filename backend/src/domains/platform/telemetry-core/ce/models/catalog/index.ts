import type { TAgentVaultTelemetryEvent } from "./agent-vault";
import type { TAppConnectionTelemetryEvent } from "./app-connection";
import type { TApprovalsTelemetryEvent } from "./approvals";
import type { TAuditLogTelemetryEvent } from "./audit-log";
import type { TBillingTelemetryEvent } from "./billing";
import type { TGatewayTelemetryEvent } from "./gateway";
import type { TIdentityTelemetryEvent } from "./identity";
import type { TKmsTelemetryEvent } from "./kms";
import type { TMiscTelemetryEvent } from "./misc";
import type { TOrganizationTelemetryEvent } from "./organization";
import type { TPamTelemetryEvent } from "./pam";
import type { TPkiTelemetryEvent } from "./pki";
import type { TProjectTelemetryEvent } from "./project";
import type { TSecretRotationTelemetryEvent } from "./secret-rotation";
import type { TSecretScanningTelemetryEvent } from "./secret-scanning";
import type { TSecretSyncTelemetryEvent } from "./secret-sync";
import type { TSecretsTelemetryEvent } from "./secrets";
import type { TTelemetryChannel } from "./shared";
import type { TSignUpTelemetryEvent } from "./sign-up";

export type * from "./agent-vault";
export type * from "./app-connection";
export type * from "./approvals";
export type * from "./audit-log";
export type * from "./billing";
export type * from "./gateway";
export type * from "./identity";
export type * from "./kms";
export type * from "./misc";
export type * from "./organization";
export type * from "./pam";
export * from "./pki";
export type * from "./project";
export type * from "./secret-rotation";
export type * from "./secret-scanning";
export type * from "./secret-sync";
export type * from "./secrets";
export * from "./sign-up";
export type * from "./shared";

export type TTelemetryEventPayload =
  | TAgentVaultTelemetryEvent
  | TAppConnectionTelemetryEvent
  | TApprovalsTelemetryEvent
  | TAuditLogTelemetryEvent
  | TBillingTelemetryEvent
  | TGatewayTelemetryEvent
  | TIdentityTelemetryEvent
  | TKmsTelemetryEvent
  | TMiscTelemetryEvent
  | TOrganizationTelemetryEvent
  | TPamTelemetryEvent
  | TPkiTelemetryEvent
  | TProjectTelemetryEvent
  | TSecretRotationTelemetryEvent
  | TSecretScanningTelemetryEvent
  | TSecretSyncTelemetryEvent
  | TSecretsTelemetryEvent
  | TSignUpTelemetryEvent;

export type TTelemetryEvent = {
  distinctId: string;
  organizationId?: string;
  organizationName?: string;
  // No PostHog person is created or updated for the event. For single-shot, unauthenticated interactions whose
  // distinctId is made up per request (an anonymous public secret share), which would inflate the person count.
  anonymous?: boolean;
  // Recorded at most once per key within the window, for read- and poll-heavy paths.
  dedup?: { key: string; ttlSeconds: number };
  // Where the action came from, copied into the properties as `channel`, for a sender whose events all come from one
  // surface.
  channel?: TTelemetryChannel;
} & TTelemetryEventPayload;
