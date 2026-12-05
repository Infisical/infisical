import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { TStoreLocks, TTransaction } from "@app/domains/lib/transactions";
import type { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { AlertDispatchOutcome } from "@app/lib/telemetry/metrics";

import { Alert } from "../models/alert";
import { AlertChannel } from "../models/alert-channel";
import { AlertHistoryEntry } from "../models/alert-history-entry";
import { TAlertPayload } from "../models/alert-payload";
import { AlertSlackMessage } from "../models/alert-slack-message";
import {
  AlertMessageOutcome,
  AlertPermissionAction,
  AlertPrincipalType,
  AlertRunStatus,
  AlertTelemetryAction,
  AlertTriggerType
} from "../models/enums";

// Stores

// Which alerts a reap or a copy covers: by id, or by the resources they are bound to.
export type TAlertSelector =
  | { ids: string[] }
  | { resourceType: string; resourceIds: string[]; orgId?: string; projectId?: string };

// The event scope rule: a resource-bound alert matches its own resource; a scope-wide one matches every resource in
// its project, or, with no project, in its org.
export type TAlertEventScope = {
  orgId: string;
  projectId?: string | null;
  resourceType: string;
  resourceId?: string | null;
  eventType: string;
};

// Owns alerts and alert_channel_memberships. Stores never join projects: the services drop alerts whose project is
// pending deletion (projectsService.listLiveProjectIds).
export type TAlertStore = {
  findById(id: string, options?: TReadOptions): Promise<Alert | null>;
  // Locks the alert row for the rest of the transaction.
  findByIdForUpdate(id: string): Promise<Alert | null>;
  // Enabled alerts of the type across every org, for the daily scan.
  listEnabledByResourceType(resourceType: string, options?: TReadOptions): Promise<Alert[]>;
  // Enabled alerts an event reaches under the scope rule. Reads the primary.
  listEnabledForEvent(scope: TAlertEventScope): Promise<Alert[]>;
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
  findScopedDuplicate(scope: TAlertEventScope & { resourceId: string }, options?: TReadOptions): Promise<Alert | null>;
  countForResource(input: {
    orgId: string;
    projectId: string | null;
    resourceType: string;
    resourceId: string;
  }): Promise<number>;
  listBySelector(selector: TAlertSelector, options?: TReadOptions): Promise<Alert[]>;
  // Locks the rows for the rest of the transaction, for a reap whose choice reads each alert's condition.
  listByResourceTypeForUpdate(input: { resourceType: string; projectId: string }): Promise<Alert[]>;
  // Distinct non-null resource ids, ordered, after `afterResourceId`. For an owner that pages through them to find
  // the ones it no longer has.
  listResourceIds(input: { resourceType: string; afterResourceId?: string; limit: number }): Promise<string[]>;
  // Distinct (resourceId, principalId) pairs of the principals of one type on channels of one type.
  listRecipientsForResources(
    input: { resourceType: string; resourceIds: string[]; channelType: string; principalType: AlertPrincipalType },
    options?: TReadOptions
  ): Promise<{ resourceId: string; principalId: string }[]>;
  // Throws StateConflictError on the single-alert-per-event unique index.
  create(alert: Alert): Promise<void>;
  // Writes every field and the channel list.
  save(alert: Alert): Promise<void>;
  // Bumps updatedAt, so a concurrent save planned from an earlier read is refused.
  touch(id: string): Promise<Alert>;
  moveToResource(input: { resourceType: string; fromResourceId: string; toResourceId: string }): Promise<void>;
  // The memberships go with them (FK cascade). Returns how many were deleted.
  deleteByIds(ids: string[]): Promise<number>;
};

// Owns alert_channels and alert_channel_recipients.
export type TAlertChannelStore = {
  findById(id: string, options?: TReadOptions): Promise<AlertChannel | null>;
  listByIds(ids: string[], options?: TReadOptions): Promise<AlertChannel[]>;
  // Every channel attached to the alert, enabled or not, in the order they were attached.
  listByAlertId(alertId: string, options?: TReadOptions): Promise<AlertChannel[]>;
  countAlertsByWorkflowIntegration(workflowIntegrationId: string, options?: TReadOptions): Promise<number>;
  create(channel: AlertChannel): Promise<void>;
  // Writes every field and replaces the recipient rows.
  save(channel: AlertChannel): Promise<void>;
  deleteByIds(ids: string[]): Promise<void>;
  // Channels holding any of these principals, recipients loaded, locked for the rest of the transaction.
  listByPrincipalsForUpdate(
    principals: { principalType: AlertPrincipalType; principalIds: string[] }[]
  ): Promise<AlertChannel[]>;
  // Deletes the principals' rows and disables directed channels left with none. Returns the channels touched.
  deleteRecipientsByPrincipals(input: { principalType: AlertPrincipalType; principalIds: string[] }): Promise<string[]>;
  // Deletes these exact rows and disables directed channels left with none.
  deleteRecipients(
    rows: { channelId: string; principalType: AlertPrincipalType; principalId: string }[]
  ): Promise<void>;
  // User recipients and their channel scope, oldest channel first, for the sweep that rechecks them.
  listUserRecipientsPage(input: {
    afterKey?: string;
    limit: number;
    statementTimeoutMs?: number;
  }): Promise<{ rows: TUserRecipientRow[]; nextKey?: string }>;
};

export type TUserRecipientRow = {
  channelId: string;
  orgId: string;
  projectId: string | null;
  userId: string;
};

export type TRecentlyAlertedTarget = { channelId: string; targetId: string };

export type TDeliveredTarget = {
  targetId: string;
  lastDeliveredAt: Date;
  // Whether every one of the channels asked about has delivered it since `since`.
  deliveredOnEveryChannelSince: boolean;
};

// Owns alert_history and alert_history_target.
export type TAlertHistoryStore = {
  // Writes the entry and its deliveries in one transaction of its own.
  create(entry: AlertHistoryEntry): Promise<void>;
  // Successful deliveries of these targets since `since`, one row per channel and target.
  listRecentlyAlertedTargets(input: {
    alertId: string;
    targetIds: string[];
    since: Date;
  }): Promise<TRecentlyAlertedTarget[]>;
  // Channels that already delivered this event. Reads the primary.
  listDeliveredChannelIdsForEvent(input: { alertId: string; eventId: string }): Promise<string[]>;
  // Targets with a successful delivery on every one of the channels in the kept history, most recent delivery first.
  listDeliveredTargets(input: { alertId: string; channelIds: string[]; since: Date }): Promise<TDeliveredTarget[]>;
  // Each alert's latest run. Reads the replica.
  listLatestRuns(alertIds: string[]): Promise<{ alertId: string; triggeredAt: Date; status: AlertRunStatus }[]>;
  // Deletes in paced batches, each in its own short transaction.
  deleteOlderThan(input: {
    before: Date;
    batchSize?: number;
    maxBatches?: number;
  }): Promise<{ deleted: number; hasMore: boolean }>;
};

// A stored message with the state of the alert and channel it came from.
export type TAlertSlackMessageWithSource = {
  message: AlertSlackMessage;
  // Null once the alert or channel is gone.
  source: {
    alertEnabled: boolean;
    channelEnabled: boolean;
    channelEncryptedConfig: Buffer;
    channelProjectId: string | null;
    // Whether the channel is still attached to the alert.
    isMember: boolean;
  } | null;
};

// Owns alert_slack_messages.
export type TAlertSlackMessageStore = {
  create(message: AlertSlackMessage): Promise<void>;
  // Oldest first.
  listByTargets(input: {
    orgId: string;
    resourceType: string;
    targetIds: string[];
  }): Promise<TAlertSlackMessageWithSource[]>;
  deleteById(id: string): Promise<void>;
  // Before the alerts are deleted: drops messages whose alert no longer posted there, and keeps the rest with a copy
  // of the channel's config, so a later event can still edit them.
  detachFromAlerts(alertIds: string[]): Promise<void>;
  deleteCreatedBefore(before: Date): Promise<number>;
};

// The channel test cooldown, kept in the key store under KeyStorePrefixes.AlertChannelTestCooldown.
export type TAlertChannelTestCooldown = {
  // False when a test for this key ran within the cooldown, with the seconds left.
  claim(key: string): Promise<{ claimed: true } | { claimed: false; retryAfterSeconds: number }>;
};

// Frozen ids, shared with pods of the previous release (legacy PgSqlLock.AlertsPerResource).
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
export type TDeliveryResult = { success: true } | { success: false; error: string };

export type TWebhookClient = {
  // POSTs the body as JSON with the headers given. SSRF checked; HTTP only when the instance allows it.
  post(input: { url: string; headers: Record<string, string>; body: string }): Promise<TDeliveryResult>;
};

export type TSlackWebhookClient = {
  post(input: { webhookUrl: string; payload: Record<string, unknown> }): Promise<TDeliveryResult>;
};

export type TPagerDutyClient = {
  // One Events API v2 trigger.
  sendEvent(input: { integrationKey: string; event: Record<string, unknown> }): Promise<TDeliveryResult>;
};

export type TAlertingMetrics = {
  recordDispatchOutcome(input: { resourceType: string; outcome: AlertDispatchOutcome }): void;
};

// Narrow views of other domains' services, so Alerting names only what it reads. Each matches the owner's method, so
// domains.ts passes the service itself.

export type TAlertUserDirectory = Pick<TUserService, "listUsersByIds">;

export type TAlertPrincipalScopeInput = {
  orgId: string;
  projectId: string | null;
  userIds: string[];
  groupIds: string[];
  // At the org scope only: keep just the org's own groups.
  checkGroupsInOrg?: boolean;
};

export type TAlertPrincipalIds = { userIds: Set<string>; groupIds: Set<string> };

export type TAlertPrincipalReach = { orgId: string; projectId: string | null } & TAlertPrincipalIds;

export type TAlertPrincipalScopeList = {
  scopes: { orgId: string; projectId: string | null; userIds: string[]; groupIds: string[] }[];
};

// Access Control. Validation and send use findPrincipalsInAlertScope; the prune uses findPrincipalsStillReaching in
// the caller's transaction, so it sees a removal not yet committed.
export type TAlertMembershipLookup = Pick<TMembershipService, "listMembers"> & {
  findPrincipalsInAlertScope(input: TAlertPrincipalScopeInput): Promise<TAlertPrincipalIds>;
  findUsersWithAlertOrgAccess(orgId: string, userIds: string[]): Promise<Set<string>>;
  findPrincipalsStillReaching(input: TAlertPrincipalScopeList): Promise<TAlertPrincipalReach[]>;
  within(tx: TTransaction): {
    findPrincipalsInAlertScope(input: TAlertPrincipalScopeInput): Promise<TAlertPrincipalIds>;
    findPrincipalsStillReaching(input: TAlertPrincipalScopeList): Promise<TAlertPrincipalReach[]>;
  };
};

// Access Control. Pending members included.
export type TAlertGroupMemberLookup = {
  listUserIdsByGroupIds(groupIds: string[]): Promise<Map<string, string[]>>;
  within(tx: TTransaction): { listUserIdsByGroupIds(groupIds: string[]): Promise<Map<string, string[]>> };
};

// Projects Core.
export type TAlertProjectLookup = {
  // Ids of projects that exist and are not pending deletion.
  listLiveProjectIds(projectIds: string[]): Promise<Set<string>>;
};

// Organizations EE's email domain service; ce never imports ee, so domains.ts passes it in, or none without EE.
export type TAlertEmailDomainLookup = {
  listVerifiedDomains(orgId: string): Promise<string[]>;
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
};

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

export type TAlertTelemetryEvent = { event: PostHogEventTypes; properties: Record<string, unknown> };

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
  // the list. Returns every current match; the engine dedups. Required for any Scheduled event.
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

  // Lets a resource have several alerts per event. Its resourceType must also be in the NOT IN list of the
  // alert_unique_single_per_event index.
  supportsMultipleAlertsPerEvent?: boolean;

  // Puts the alert's description in notifications and tests. Off by default: other products' forms saved
  // descriptions as notes that were never sent.
  sendsAlertDescription?: boolean;

  assertConditionInScope?(input: {
    projectId?: string | null;
    resourceId?: string | null;
    condition: unknown;
    previousCondition?: unknown;
  }): Promise<void>;

  assertChannelTypesAllowed?(input: { orgId: string; channelTypes: string[] }): Promise<void>;

  recipientPolicy?: TAlertRecipientPolicy;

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

export type TScheduledAlertProvider<TTarget = unknown> = TResourceAlertProvider<TTarget> &
  Required<Pick<TResourceAlertProvider<TTarget>, "findScheduledTargets">>;

export type TEventAlertProvider<TTarget = unknown> = TResourceAlertProvider<TTarget> &
  Required<Pick<TResourceAlertProvider<TTarget>, "findEventTargets">>;
