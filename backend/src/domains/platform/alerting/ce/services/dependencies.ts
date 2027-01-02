import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TelemetryEventType } from "@app/domains/lib/telemetry";
import { TStoreLocks } from "@app/domains/lib/transactions";
import type { TPermissionCheck } from "@app/domains/platform/access-control/ce/module";
import type { OrgPermissionSet } from "@app/domains/platform/organizations/ce/module";
import { AlertDispatchOutcome } from "@app/lib/telemetry/metrics";

import { Alert } from "../models/alert";
import { AlertChannel } from "../models/alert-channel";
import { AlertHistoryEntry } from "../models/alert-history-entry";
import { AlertSlackMessage } from "../models/alert-slack-message";
import {
  AlertChannelType,
  AlertMessageOutcome,
  AlertPermissionAction,
  AlertPrincipalType,
  AlertRunStatus,
  AlertTelemetryAction,
  AlertTriggerType
} from "../models/enums";

// Stores. Every fetch takes trailing read options (replica by default); a caller that acts on an empty result passes
// { readFrom: ReadFrom.Primary }. A store never opens a transaction. create and save never write createdAt or updatedAt:
// the database sets them, and the returned model carries what was written.

// Which alerts a reap covers: by id, or by the resources they are bound to.
export type TAlertSelector =
  | { ids: string[] }
  | { resourceType: string; resourceIds: string[]; orgId?: string; projectId?: string };

// An event reaches enabled Event-triggered alerts of its resource type and event that have an enabled channel: with
// a resourceId, the alerts bound to it; without one, the scope-wide alerts. A projectId matches alerts of that project
// or of no project; without one, any project. Dispatch drops channels created after the event.
export type TAlertEventScope = {
  orgId: string;
  projectId?: string | null;
  resourceType: string;
  resourceId?: string | null;
  eventType: string;
};

// Owns alerts and alert_channel_memberships. Never joins projects: services drop alerts whose project is pending
// deletion with dropPendingDeletion or findLiveAlert (services/helpers/pending-deletion.ts).
export type TAlertStore = {
  findById(id: string, options?: TReadOptions): Promise<Alert | null>;
  // Locks the alert row for the rest of the transaction.
  findByIdForUpdate(id: string): Promise<Alert | null>;
  // Enabled Scheduled alerts of the type across every org that have an enabled channel, oldest first.
  listEnabledScheduledByResourceType(resourceType: string, options?: TReadOptions): Promise<Alert[]>;
  listEnabledForEvent(scope: TAlertEventScope, options?: TReadOptions): Promise<Alert[]>;
  // A falsy projectId matches alerts with no project; resourceId null matches scope-wide alerts, undefined any.
  listByScope(
    filter: {
      orgId: string;
      resourceType: string;
      projectId?: string | null;
      resourceId?: string | null;
      enabled?: boolean;
    },
    options?: TReadOptions
  ): Promise<Alert[]>;
  listByChannelId(channelId: string, options?: TReadOptions): Promise<Alert[]>;
  // An alert already on this resource and event, in the same org and project.
  findScopedDuplicate(
    scope: { orgId: string; projectId: string | null; resourceType: string; resourceId: string; eventType: string },
    options?: TReadOptions
  ): Promise<Alert | null>;
  // Inside the transaction that holds the alerts-per-resource lock.
  countForResource(input: {
    orgId: string;
    projectId: string | null;
    resourceType: string;
    resourceId: string;
  }): Promise<number>;
  // Whole org when projectId is null, otherwise just that project.
  countInScope(input: { orgId: string; projectId: string | null; excludeResourceTypes: string[] }): Promise<number>;
  listBySelector(selector: TAlertSelector, options?: TReadOptions): Promise<Alert[]>;
  // Locked in id order for the rest of the transaction, so the caller can decide from each condition which to delete.
  listByResourceTypeForUpdate(input: { resourceType: string; projectId: string }): Promise<Alert[]>;
  // Distinct non-null resource ids after `afterResourceId`, in order. Owners page through to the end to find the
  // ones they deleted, and skip ids that are not theirs (such as non-uuid ones).
  listResourceIds(
    input: { resourceType: string; afterResourceId?: string; limit: number },
    options?: TReadOptions
  ): Promise<string[]>;
  // Distinct (resourceId, principalId) pairs of one principal type on channels of one type.
  listRecipientsForResources(
    input: {
      resourceType: string;
      resourceIds: string[];
      channelType: AlertChannelType;
      principalType: AlertPrincipalType;
    },
    options?: TReadOptions
  ): Promise<{ resourceId: string; principalId: string }[]>;
  // Throws StateConflictError on the single-alert-per-event unique index; the services answer it with
  // RuleViolationError "An alert for this resource and event already exists".
  create(alert: Alert): Promise<Alert>;
  // Writes every alert field and the channel list. The update trigger bumps updatedAt even when nothing changed.
  // Null when the row is gone.
  save(alert: Alert): Promise<Alert | null>;
  moveToResource(input: { resourceType: string; fromResourceId: string; toResourceId: string }): Promise<void>;
  // Memberships go with them (FK cascade). Returns how many alerts were deleted.
  deleteByIds(ids: string[]): Promise<number>;
};

// A recipient row with its channel's scope, for the prune.
export type TRecipientInScope = {
  channelId: string;
  orgId: string;
  projectId: string | null;
  principalType: AlertPrincipalType;
  principalId: string;
};

// Owns alert_channels and alert_channel_recipients.
export type TAlertChannelStore = {
  findById(id: string, options?: TReadOptions): Promise<AlertChannel | null>;
  // Attached to the alert, oldest first.
  listByAlertId(alertId: string, options?: TReadOptions): Promise<AlertChannel[]>;
  listByAlertIds(alertIds: string[], options?: TReadOptions): Promise<AlertChannel[]>;
  // Locked for the rest of the transaction, oldest first. An update applies its prepared change to these fresh rows,
  // so a concurrent prune or integration delete is not written back.
  listByAlertIdForUpdate(alertId: string): Promise<AlertChannel[]>;
  // The alerts posting through a Slack integration, for a count the service filters by live project.
  listAlertsByWorkflowIntegration(
    workflowIntegrationId: string,
    options?: TReadOptions
  ): Promise<{ alertId: string; projectId: string | null }[]>;
  // Inserts the channel, its recipients and its membership of the alert.
  create(channel: AlertChannel, alertId: string): Promise<AlertChannel>;
  // Writes the channel row, and its recipient rows only when the channel's recipients were replaced. Null when the
  // row is gone.
  save(channel: AlertChannel): Promise<AlertChannel | null>;
  deleteByIds(ids: string[]): Promise<void>;
  // Unlocked: the delete that follows decides.
  listRecipientsByPrincipals(
    principals: { principalType: AlertPrincipalType; principalIds: string[] }[],
    options?: TReadOptions
  ): Promise<TRecipientInScope[]>;
  // Deletes these rows, then disables directed channels left with none, in one statement each.
  deleteRecipients(rows: Pick<TRecipientInScope, "channelId" | "principalType" | "principalId">[]): Promise<void>;
  deleteRecipientsByPrincipals(input: { principalType: AlertPrincipalType; principalIds: string[] }): Promise<void>;
  // User recipient rows with their channel's scope, by (channelId, principalId), for the sweep.
  listUserRecipients(
    input: { after?: { channelId: string; userId: string }; limit: number },
    options?: TReadOptions
  ): Promise<TRecipientInScope[]>;
};

export type TRecentlyAlertedTarget = { channelId: string; targetId: string };

export type TDeliveredTarget = {
  targetId: string;
  lastDeliveredAt: Date;
  // Whether every one of the channels asked about delivered it since `since`.
  deliveredOnEveryChannelSince: boolean;
};

// Owns alert_history and alert_history_target.
export type TAlertHistoryStore = {
  // Writes the entry and its deliveries; the caller's transaction keeps them together.
  create(entry: AlertHistoryEntry): Promise<void>;
  // Successful deliveries of these targets since `since`. The dedup passes the primary.
  listRecentlyAlertedTargets(
    input: { alertId: string; targetIds: string[]; since: Date },
    options?: TReadOptions
  ): Promise<TRecentlyAlertedTarget[]>;
  // Channels that already delivered this event. The event path passes the primary.
  listDeliveredChannelIdsForEvent(
    input: { alertId: string; eventId: string },
    options?: TReadOptions
  ): Promise<string[]>;
  // Of these targets, those with a successful delivery on every one of the channels in the kept history.
  listDeliveredTargets(
    input: { alertId: string; channelIds: string[]; since: Date; targetIds: string[] },
    options?: TReadOptions
  ): Promise<TDeliveredTarget[]>;
  listLatestRuns(
    alertIds: string[],
    options?: TReadOptions
  ): Promise<{ alertId: string; triggeredAt: Date; status: AlertRunStatus }[]>;
  // One batch of the oldest entries before `before`, under a 30 second statement timeout. Returns how many.
  deleteBatchOlderThan(before: Date, limit: number): Promise<number>;
};

// A stored message with the state of the alert and channel it came from; null once the alert or channel is gone.
export type TAlertSlackMessageWithSource = {
  message: AlertSlackMessage;
  source: {
    alertEnabled: boolean;
    channelEnabled: boolean;
    channelEncryptedConfig: Buffer;
    channelProjectId: string | null;
    isMember: boolean;
  } | null;
};

// Owns alert_slack_messages.
export type TAlertSlackMessageStore = {
  create(message: AlertSlackMessage): Promise<void>;
  // Oldest first. Resolution passes the primary, so a message posted a moment ago is found.
  listByTargets(
    input: { orgId: string; resourceType: string; targetIds: string[] },
    options?: TReadOptions
  ): Promise<TAlertSlackMessageWithSource[]>;
  deleteById(id: string): Promise<void>;
  // Before a reap by resource deletes the alerts: drops messages whose alert no longer posted there, and keeps the
  // rest with a copy of the channel's config and project, so a later event can still edit them.
  detachFromAlerts(alertIds: string[]): Promise<void>;
  deleteCreatedBefore(before: Date): Promise<number>;
};

// One channel test per actor, org and channel type at a time, in the key store.
export type TAlertChannelTestCooldownCache = {
  claim(input: {
    orgId: string;
    actorId: string;
    channelType: string;
  }): Promise<{ claimed: true } | { claimed: false; retryAfterSeconds: number }>;
};

export type TAlertRecipientSweepPosition = { channelId: string; userId: string };

// Where the out-of-scope recipient sweep stopped, so the next run carries on from there.
export type TAlertRecipientSweepCursorCache = {
  load(): Promise<TAlertRecipientSweepPosition | undefined>;
  save(position: TAlertRecipientSweepPosition | undefined): Promise<void>;
};

// Frozen ids, shared with pods of the previous release.
export type TAlertingLocks = {
  alertsPerResource(resourceType: string, resourceId: string): Promise<void>;
};

export type TAlertingStores = {
  alertStore: TAlertStore;
  alertChannelStore: TAlertChannelStore;
  alertHistoryStore: TAlertHistoryStore;
  alertSlackMessageStore: TAlertSlackMessageStore;
  alertingLocks: TAlertingLocks;
  locks: TStoreLocks;
};

// Clients

// How one HTTP delivery ended. `error` is a message an admin can read.
export type TDeliveryResult = { success: true } | { success: false; error: string; statusCode?: number };

export type TWebhookClient = {
  // POSTs the body with the headers given. SSRF checked; http:// and private addresses only where the instance allows.
  post(input: { url: string; headers: Record<string, string>; body: string }): Promise<TDeliveryResult>;
};

export type TSlackWebhookClient = {
  post(input: { webhookUrl: string; payload: Record<string, unknown> }): Promise<TDeliveryResult>;
};

export type TMicrosoftTeamsWebhookClient = {
  post(input: { webhookUrl: string; payload: object }): Promise<TDeliveryResult>;
};

export type TPagerDutyClient = {
  // One Events API v2 event.
  sendEvent(input: { event: Record<string, unknown> }): Promise<TDeliveryResult>;
};

export type TIncidentIoClient = {
  // One event to an HTTP alert source, with the source token as a bearer header.
  sendEvent(input: { url: string; token: string; event: Record<string, unknown> }): Promise<TDeliveryResult>;
};

export type TAlertingMetrics = {
  recordDispatchOutcome(input: { resourceType: string; outcome: AlertDispatchOutcome }): void;
};

// Channels

// A channel's config, encrypted with the project's SecretManager data key, or the org's for an org alert. Built
// outside any transaction (it calls KMS).
export type TAlertChannelCipher = {
  encrypt(config: Record<string, unknown>): Buffer;
  decrypt(encryptedConfig: Buffer): Record<string, unknown>;
};

// Ciphers are cached per call site, not here: the data key can rotate between runs.
export type TAlertChannelCiphers = {
  // The project's SecretManager data key when projectId is set, otherwise the org's data key.
  forScope(scope: { orgId: string; projectId?: string | null }): Promise<TAlertChannelCipher>;
};

export type TAlertRecipient = { userId?: string; email: string; firstName?: string | null };

export type TChannelTargetResult = { targetId: string; success: boolean; error?: string };

export type TChannelSendResult = {
  success: boolean;
  error?: string;
  targetResults?: TChannelTargetResult[];
  rejectedRecipients?: string[];
};

export type TChannelSendInput = {
  channel: { id: string; orgId: string; projectId: string | null; alertId: string | null };
  // Decrypted and parsed against configSchema.
  config: Record<string, unknown>;
  payload: TAlertPayload;
  // Present for a directed channel: one message addressed to all of them.
  recipients?: TAlertRecipient[];
};

// One per channel type: how its config is checked and how it delivers.
export type TAlertChannelSender = {
  channelType: AlertChannelType;
  // Addresses recipients (email), so it cannot deliver without them.
  directed: boolean;
  // Config fields redacted in responses and kept from the stored config when a save leaves them out.
  secretFields: string[];
  configSchema: z.ZodTypeAny;
  // Caps the targets one run sends; the rest wait for the next run.
  maxTargetsPerRun?: number;
  requiredOrgPermission?: { permission: TPermissionCheck<OrgPermissionSet>; message: string };
  // Refuses reusing stored secrets for a config that points somewhere else.
  assertStoredSecretsReusable?(incoming: Record<string, unknown>, stored: Record<string, unknown>): void;
  assertConfigInScope?(input: { orgId: string; config: Record<string, unknown> }): Promise<void>;
  getWorkflowIntegrationId?(config: Record<string, unknown>): string;
  send(input: TChannelSendInput): Promise<TChannelSendResult>;
};

export type TAlertChannelSenders = Readonly<Record<AlertChannelType, TAlertChannelSender>>;

// Organizations EE's email domain service. ce never imports ee, so domains.ts passes it in.
export type TAlertEmailDomainLookup = {
  listVerifiedDomains(orgId: string, options?: TReadOptions): Promise<string[]>;
};

// Payload

export type TAlertSeverity = "critical" | "error" | "warning" | "info";

export type TAlertItem = {
  id: string;
  // Primary label, such as a certificate's common name.
  title: string;
  // Secondary label, such as a serial number.
  identifier?: string;
  fields?: Array<{ label: string; value: string }>;
  summary?: string;
  severity?: TAlertSeverity;
  resource?: Record<string, unknown>;
  // The item's page in the app; email and Slack link its title there.
  url?: string;
};

// What a provider builds once per run; each channel renders it in its own format.
export type TAlertPayload = {
  alert: {
    id: string;
    name: string;
    orgId: string;
    projectId?: string;
    // Dot-namespaced, such as "pki.certificate".
    resourceType: string;
    resourceId?: string;
    // Display label for the condition, such as "30d".
    condition?: string;
    // Trimmed, and absent when the alert has none.
    description?: string;
    viewUrl: string;
  };
  // Dot-namespaced, such as "pki.certificate.expiration".
  eventKey: string;
  eventLabel: string;
  // CloudEvents `type`, such as "com.infisical.pki.certificate.expiration".
  webhookType: string;
  webhookSource?: string;
  // Display noun of the items, such as "Certificate".
  resourceKind: string;
  // Display noun of what the alert is configured on, such as "Machine Identity".
  resourceOwnerKind: string;
  severity: TAlertSeverity;
  summary: string;
  items: TAlertItem[];
  // Set when a later event may edit this message in place.
  resolvableTargetId?: string;
};

// Provider contract

export type TAlertEventRef = { resourceType: string; eventKey: string };

export type TAlertEventDefinition = {
  key: string;
  triggerType: AlertTriggerType;
  conditionSchema: z.ZodTypeAny;
  // For an event-triggered alert, the outbox event that fires it.
  sourceEvent?: TAlertEventRef;
};

export type TAlertPermissionInput = {
  action: AlertPermissionAction;
  orgId: string;
  projectId?: string | null;
  resourceId?: string | null;
  actor: TActorContext;
};

export type TAlertRecipientPolicy = {
  atOrgScope?: boolean;
  allowEmailAddresses?: boolean;
  allowProjectAdmins?: boolean;
};

export type TAlertRecipientScope = {
  projectId: string | null;
  allowEmailAddresses: boolean;
  allowProjectAdmins?: boolean;
  allowApprovers?: boolean;
};

export type TAlertApprovers = { userIds: string[]; groupIds: string[] };

export type TAlertContext = {
  id: string;
  name: string;
  orgId: string;
  projectId?: string | null;
  resourceType: string;
  resourceId?: string | null;
  eventType: string;
  condition: unknown;
};

export type TFindEventTargetsInput = {
  orgId: string;
  projectId?: string | null;
  resourceId?: string | null;
  eventType: string;
  condition: unknown;
  targetIds: string[];
  payload: Record<string, unknown>;
};

export type TAlreadyAlertedFilter = { alertId: string; channelIds: string[]; since: Date };

export type TFindScheduledTargetsInput = {
  orgId: string;
  projectId?: string | null;
  resourceId?: string | null;
  eventType: string;
  condition: unknown;
  asOf: Date;
  alreadyAlerted?: TAlreadyAlertedFilter;
};

export type TAlertFilterValue = { id: string; name: string | null };

export type TAlertFilters = Record<string, TAlertFilterValue[]>;

export type TAlertTelemetryInput = {
  action: AlertTelemetryAction;
  orgId: string;
  projectId: string | null;
  resourceId: string | null;
  eventType: string;
};

export type TAlertTelemetryEvent = { event: TelemetryEventType; properties: Record<string, unknown> };

export type TAlertMessageResolution = {
  outcome: AlertMessageOutcome;
  resolvedAt: Date;
  actorName?: string | null;
  comment?: string | null;
};

export type TAlertMessageResolver = {
  openingEvents: string[];
  // May include event keys no alert can subscribe to, such as a request being cancelled.
  closingEvents: string[];
  // Reads each target's current state and returns only the targets that are closed.
  resolveTargets(input: {
    orgId: string;
    projectId?: string | null;
    targetIds: string[];
  }): Promise<Map<string, TAlertMessageResolution>>;
};

// What a product registers so its resources can have alerts. Permission and license checks are the provider's.
export type TResourceAlertProvider<TTarget = unknown> = {
  // Dot-namespaced, such as "pki.certificate".
  resourceType: string;
  events: TAlertEventDefinition[];

  // Targets due for this alert's scope and condition, most urgent first: a channel's per-run cap keeps the head of
  // the list. Returns every current match; dispatch dedups. Required for any Scheduled event.
  findScheduledTargets?(input: TFindScheduledTargetsInput): Promise<TTarget[]>;

  // The targets an event named. Drops a missing row rather than throwing, and reads the primary, since the target
  // usually commits with the event. Required for any Event-triggered event.
  findEventTargets?(input: TFindEventTargetsInput): Promise<TTarget[]>;

  // Deep link to the alert's resource, resolved once per run.
  buildViewUrl(alert: TAlertContext): Promise<string>;

  buildPayload(alert: TAlertContext, targets: TTarget[], viewUrl: string): TAlertPayload;

  // Stable across runs: dedup and history key on it.
  targetId(target: TTarget): string;

  // Hours; DEFAULT_DEDUP_WINDOW_HOURS when absent.
  dedupWindowHours?(condition: unknown): number;

  // Throws when the actor may not take the action on an alert of this resource.
  assertPermission(input: TAlertPermissionInput): Promise<void>;

  supportsScopeWideAlerts?: boolean;

  // For alerts that are a setting on a resource (secret reminders) rather than alerts users manage on an alerts page:
  // they don't count toward, and aren't refused by, the per-scope alert cap.
  exemptFromScopeAlertLimit?: boolean;

  // Lets a resource have several alerts per event. Its resourceType must also be in the NOT IN list of the
  // alert_unique_single_per_event index.
  supportsMultipleAlertsPerEvent?: boolean;

  // Puts the alert's description in notifications and tests. Off by default: other products' forms saved
  // descriptions as notes that were never sent.
  sendsAlertDescription?: boolean;

  allowsOneEmailToAllRecipients?: boolean;

  recordDeliveryFailure?(failure: TAlertDeliveryFailure): Promise<void>;

  assertConditionInScope?(input: {
    projectId?: string | null;
    resourceId?: string | null;
    condition: unknown;
    previousCondition?: unknown;
  }): Promise<void>;

  assertChannelTypesAllowed?(input: { orgId: string; channelTypes: string[] }): Promise<void>;

  recipientPolicy?: TAlertRecipientPolicy;

  // The users and groups `approvers` recipients reach for these targets, read from the primary at send time; only a
  // provider with it accepts `approvers`. Every target of a run reaches them all, so implement it only for events that
  // name one target.
  findApprovers?(input: { eventType: string; targets: TTarget[] }): Promise<TAlertApprovers>;

  includeLastRun?: boolean;

  getWebhookSource?(input: { alertId: string; resourceId?: string | null }): string | undefined;

  getResourceNames?(input: { orgId: string; resourceIds: string[] }): Promise<Map<string, string>>;

  getFilters?(input: {
    orgId: string;
    projectId: string | null;
    alerts: { id: string; condition: unknown }[];
  }): Promise<Map<string, TAlertFilters>>;

  resolveProjectId?(input: { orgId: string; resourceId?: string | null }): Promise<string>;

  getTelemetryEvent?(input: TAlertTelemetryInput): TAlertTelemetryEvent | undefined;

  // Throws when a resource-bound alert's resource is outside the alert's org or project. Returns at once for a
  // scope-wide alert.
  assertResourceInScope(input: { orgId: string; projectId?: string | null; resourceId?: string | null }): Promise<void>;

  // Lets a channel that can edit a sent message (Slack app) mark an opening event's message with its outcome.
  messageResolver?: TAlertMessageResolver;
};

export type TAlertDeliveryFailureChannel = {
  channelId: string;
  channelName: string;
  channelType: string;
  error?: string;
  failedRecipients?: string[];
  failedRecipientCount?: number;
  refusedRecipients?: string[];
  refusedRecipientCount?: number;
};

export type TAlertDeliveryFailure = {
  orgId: string;
  projectId: string | null;
  alertId: string;
  name: string;
  resourceType: string;
  resourceId: string | null;
  resourceName: string | null;
  eventType: string;
  status: "partial" | "failed";
  channels: TAlertDeliveryFailureChannel[];
};

export type TScheduledAlertProvider<TTarget = unknown> = TResourceAlertProvider<TTarget> &
  Required<Pick<TResourceAlertProvider<TTarget>, "findScheduledTargets">>;

export type TEventAlertProvider<TTarget = unknown> = TResourceAlertProvider<TTarget> &
  Required<Pick<TResourceAlertProvider<TTarget>, "findEventTargets">>;
