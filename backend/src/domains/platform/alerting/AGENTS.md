# Alerting domain

"Notify me when X happens" on resources other products own: alert CRUD, channels and their recipients, scheduled and
event-triggered dispatch, alert history, and the Slack messages a later event may edit. Owns `alerts`,
`alert_channels`, `alert_channel_recipients`, `alert_channel_memberships`, `alert_history`, `alert_history_target` and
`alert_slack_messages`; nothing outside the domain reads or writes them. Depends on Events (the outbox), KMS Core
(channel configs and stored Slack messages), Organizations (the `slack-app` channel's org permission), Workflow
Integrations (Slack app channels), Access Control and User Accounts (recipients), Projects (projects pending deletion)
and Organizations EE's verified email domains, which `domains.ts` passes in.

How code outside the domain adds a provider, reaps alerts and cleans up recipients is in `backend/AGENTS.md`
("Alerting"). This file is for changing the domain itself.

| Piece                                                | Holds                                                                                                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ce/module.ts`                                       | `AlertingModule` and the domain's public surface: services, `registerProvider`, `start`, the two outbox consumers, models, enums and the provider contract         |
| `ce/services/dependencies.ts`                        | `TResourceAlertProvider` (the provider contract), the store contracts, `TAlertChannelSender`, and the port for Organizations EE's email domain service             |
| `ce/services/provider-registry/registry.ts`          | `AlertProviderRegistry`: registration checks, the event key sets the consumers read, `findEventsBySource`                                                          |
| `ce/services/alerts/`                                | `AlertService`, the alert API (CRUD, `countAlertsUsingSlackIntegration`, `getTelemetryEvent`)                                                                      |
| `ce/services/alert-lifecycle/`                       | `AlertLifecycleService` and `AlertLifecycleTransaction`: alerts products keep on their own resources (prepare, apply, move, copy) and every reap                   |
| `ce/services/alert-recipients/`                      | `AlertRecipientService` and `AlertRecipientTransaction`: who a channel reaches at send time, and recipient cleanup when principals lose access                     |
| `ce/services/alert-dispatch/service.ts`              | `AlertDispatchService`: the daily cron, the `alert-dispatch` job, the event path (`runAlertForEvent`), history writes and `listDeliveredTargets`                   |
| `ce/services/alert-channels/`, `alert-channel-test/` | Channel validation on create and update; `POST /channels/test` with its cooldown                                                                                   |
| `ce/services/channels/`                              | One `TAlertChannelSender` per channel type (`email`, `slack`, `slack-app`, `microsoft-teams`, `webhook`, `pagerduty`), built in `senders.ts`                       |
| `ce/services/alert-message-resolution/`              | Edits stored Slack messages once their targets close                                                                                                               |
| `ce/services/consumers/`                             | `AlertEventConsumer` (`alert`) and `AlertMessageResolutionConsumer` (`alert-message-resolution`)                                                                   |
| `ce/services/helpers/`                               | `AlertChannelCiphers`, `DispatchQueue`, alert write plans (`alert-writes.ts`), recipient scope rules                                                               |
| `ce/data-access/`                                    | One store per table group, and `PostgresAlertingLocks`                                                                                                             |
| `ce/router/alerting-router.ts`                       | `registerAlertingRouter` (`/api/v1/alerts`) and `registerAlertSlackIntegrationRouter` (`/workflow-integrations/slack/:id/alert-count`), mounted in `api-routes.ts` |

## Wiring

- **The module exposes `alertEventConsumer` and `alertMessageResolutionConsumer`, and `server/routes/index.ts`
  registers them** with `domains.events.registerConsumer`, because no domain registers its own outbox consumers. Never
  rename `ALERT_EVENT_CONSUMER` or `ALERT_MESSAGE_RESOLUTION_CONSUMER`: the outbox keys delivery state on them.
- **`start()` seals the registry, starts the `alert-dispatch` queue worker and registers the `daily-alert-processing`
  cron, and it must run after every `registerProvider` and before `domains.events.start()`**, because the consumers'
  `subscribesTo` reads the sealed registry's key sets. `register` after `seal` throws, and so does a second `start()`.
- **`AlertingQueues` names and `TAlertDispatchJob` are frozen** (`ce/services/helpers/dispatch-queue.ts`): pods of the previous
  release share the queue during a rolling deploy, so add only optional job fields. One job per alert id at a time
  (`jobId: alert-dispatch-<alertId>`), so an alert still queued from the last run is not queued twice.
- **Approvals' Slack DM close reads `alertProviderRegistry`** (from `ce/module.ts`, wired in `server/routes/index.ts`)
  and the Slack message helpers exported beside it, so its DMs take their closing wording from each provider's
  `messageResolver`. Keep `get` and `messageClosingKeys` on it.
- **Providers live with the code that owns their resource and import only `ce/module.ts`.** Tests outside the domain
  may also import the fakes in `ce/testing/` (`FakeAlertLifecycleService`, `FakeAlertRecipientService`, `buildAlerting`).
- **Config comes in through `TAlertingConfig`** (`siteUrl`, `isCloud`, the webhook HTTP and internal IP switches);
  nothing here calls `getConfig()`, so tests can set each value and the domain never reads env at call time.

## Dispatch

- **Scheduled alerts dedup per `(channel, target)`** against `alert_history` within the provider's
  `dedupWindowHours` (`DEFAULT_DEDUP_WINDOW_HOURS` when absent). `runAlert` passes `alreadyAlerted` to
  `findScheduledTargets` and then dedups again from the primary, so dedup holds even for a provider that ignores the
  filter.
- **Event alerts never dedup across events.** An event that fired is one the customer asked to hear about.
  `dispatchEvent` skips only the channels that already delivered this event id (`listDeliveredChannelIdsForEvent`), so
  an outbox retry never sends twice.
- **Every event-path read goes to the primary**: `listEnabledAlertsForEvent`, the channel and history lookups in
  `dispatchEvent`, and the provider's `findEventTargets`. An empty read there marks the event delivered for good,
  so a lagging replica would lose the notification. The scheduled path reads the alert and its channels from the primary too, so a run
  never works from a lagging replica's copy of them.
- **An event only reaches channels created at or before its `occurredAt`**, because the outbox retries an event for
  about an hour and each retry looks the alerts up again; without the cut, a channel added meanwhile hears about
  something that happened before it existed.
- **A channel's `maxTargetsPerRun` keeps the head of the target list.** On the scheduled path the tail waits for the
  next run; on the event path it is dropped with a warning.
- **The history write is retried, then logged, never thrown** (`recordHistory`). The channels already sent, so a
  throw can't undo anything and would re-notify on the event path. A channel that reached only some destinations is
  recorded as delivered.
- **A provider with `recordDeliveryFailure` hears about every run whose email channels missed someone**, as `partial`
  or `failed`, after the history write is attempted. Only email channels count, only plain email addresses are listed (at most
  `MAX_REPORTED_ADDRESSES` failed and as many refused per audit entry, with the full counts beside them), and SMTP errors have addresses redacted to `[address]`.
  The call is caught and logged, so a failing recorder never fails the run. `recordDeliveryFailureAuditLog` builds it
  as the `alert-delivery-failed` audit event.
- **Every read that serves alerts or channels drops projects pending deletion through `dropPendingDeletion` or
  `findLiveAlert`** (`ce/services/helpers/pending-deletion.ts`), because stores never join `projects`.
- **The daily cron prunes** `alert_history` in paced batches and stored Slack messages older than
  `ALERT_HISTORY_RETENTION_DAYS`, which also caps `MAX_DEDUP_WINDOW_HOURS`.

## Channels

- **A new delivery medium is a `TAlertChannelSender`** under `ce/services/channels/<type>/`, added to
  `buildAlertChannelSenders`, never a provider. `directed: true` means it addresses recipients (email) and is skipped
  without any; undirected channels carry their destination in config. A directed sender addresses every entry in
  `recipients` in one message and returns the addresses the server refused in `rejectedRecipients`.
- **Email sends one message per recipient** unless the channel config sets `sendOneEmailToAllRecipients` and the
  provider sets `allowsOneEmailToAllRecipients`; then `getRecipientBatches` puts up to `MAX_RECIPIENTS_PER_MESSAGE`
  recipients on each message. Create, update and test sends refuse the setting for any other provider
  (`assertChannelConfigsAllowed`), because one message shows every recipient's address to the others.
- **`secretFields` drive redaction on read and keep-from-stored on update** (`ce/services/helpers/channel-config.ts`): a secret
  field left out keeps its stored value, one sent empty clears it. A sender whose config points somewhere new
  implements `assertStoredSecretsReusable`, so a stored secret is never sent to a new destination.
- **A config that names something else the org owns implements `assertConfigInScope`**, which runs on create and
  whenever that reference changes, so an alert can't post through another org's resource. A sender that posts through
  a workflow integration (`slack-app`) also implements `getWorkflowIntegrationId`, which mirrors the id into
  `alert_channels.workflowIntegrationId`, because the config is encrypted and can't be queried.
- **Channel configs are encrypted, never stored or returned in plaintext.** `AlertChannelCiphers.forScope` uses the
  project's SecretManager data key, or the org's data key for an org alert, and is called outside any transaction
  since it may call KMS. Cache a cipher per run, not in the service: the data key can rotate.
- **Test sends use generic sample data at info severity** (`buildTestPayload`), so a test never pages an on-call
  rotation, and the cooldown (`AlertChannelTestCooldownCache`, one test per actor, org and channel type) is claimed last so
  a rejected config doesn't spend it.

## Slack app messages

- **A provider's `messageResolver` lets `slack-app` edit a request message once the request closes.** When a payload
  has one item and the alert's event is in `openingEvents`, dispatch sets `resolvableTargetId` and the sender stores
  each posted message in `alert_slack_messages`, encrypted with the org's data key. A failed store is logged, never
  thrown, since throwing would post again on retry.
- **`resolveMessages` runs from both sides**: the `alert-message-resolution` consumer on a `closingEvents` key,
  whether or not an alert subscribes, and `runAlertForEvent` right after an opening event's messages are stored, for a
  request that closed first. A failed edit there emits `AlertMessageUpdateFailedEventV1`, so only the edit retries.
  Closing keys no alert should offer (PAM's cancelled and expired) stay out of the provider's `events`.
- **A reap by resource keeps its Slack messages, detached** (`detachFromAlerts`, with a copy of the channel's config
  and project), because deleting a resource closes its open requests and those messages still need the edit.
  `deleteAlertsByIds` and `AlertService.deleteAlert` drop them.

## Alerts

- **One alert per `(scope, resource, event)` for resource-bound alerts**, enforced by the partial
  `alert_unique_single_per_event` index. A provider with `supportsMultipleAlertsPerEvent` gets up to
  `MAX_ALERTS_PER_RESOURCE`, and its `resourceType` must be in that index's `NOT IN`; the count runs under
  `alertingLocks.alertsPerResource` in the insert's transaction, since the index doesn't cover it.
- **`alertsPerResource` is a frozen lock key** (`ce/data-access/alerting-locks.ts`): `alerts-per-resource:<resourceType>:<resourceId>`
  hashed with `pgAdvisoryLockHashText`, not `hashtextextended`, because pods of the previous release take that lock. Changing it lets an
  old and a new pod both pass the limit.
- **Scope-wide alerts (`supportsScopeWideAlerts`) have no `resourceId`.** `listEnabledForEvent` matches the resource
  exactly: the bound alerts for a `resourceId`, the resource-less ones when it is null. How an event's `projectId`
  narrows the match is a provider rule in `backend/AGENTS.md`. An event definition with `sourceEvent` lets a
  scope-wide provider hear another provider's events: the consumer runs the source resource's alerts plus the
  resource-less alerts of every event sourced from it (`findEventsBySource`).
- **`triggerType` comes from the provider's event definition** when an alert is written, never from a request.
- **The only permission checks the domain makes itself** are the `slack-app` channel's org Settings read
  (`requiredOrgPermission`) and `assertActorMayGroupRecipients`: a grouped email channel that lists users or groups
  needs org Member read (and Groups read for a group), checked on create, on test sends, and on update when grouping
  turns on or a recipient is added. Everything else is the provider's `assertPermission`.
- **Every provider hook is opt-in, and its absence must keep the default behaviour.** Don't branch on a resource type
  in the router or services; add a hook to `TResourceAlertProvider` instead. Audit logs are not a hook: the router
  records `CREATE_ALERT`, `UPDATE_ALERT`, `DELETE_ALERT` and `TEST_ALERT_CHANNEL` with `resourceType`, `resourceId`
  and `resourceName` for every type. The one domain-side audit event, `alert-delivery-failed`, comes through the
  `recordDeliveryFailure` hook because only the provider's wiring holds an audit recorder.

## Provider hooks

| Hook                                  | Effect                                                                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assertConditionInScope`              | Checks the IDs inside a condition, on create and on update; `previousCondition` lets it check only newly added IDs                                  |
| `recipientPolicy.atOrgScope`          | Validates and resolves user and group recipients against the org instead of the alert's project                                                     |
| `recipientPolicy.allowEmailAddresses` | Accepts `email` recipients, and makes test sends validate recipients as create and update do instead of dropping out-of-scope ones                  |
| `recipientPolicy.allowProjectAdmins`  | Accepts `project-admins`                                                                                                                            |
| `findApprovers`                       | Accepts `approvers` and names, at send time, the users and groups they reach for a run's targets; only for events that name one target             |
| `assertChannelTypesAllowed`           | Gates paid channel types on create, and on update for added, retyped or re-enabled channels only                                                    |
| `getResourceNames`                    | `resourceName` in responses and audit events; required for resource-bound alerts                                                                    |
| `getFilters`                          | Read-only `{ id, name }` lists for the IDs inside a condition (null name for a deleted ID), instead of ID filters on another domain's list endpoint |
| `includeLastRun`                      | Adds `lastRun` to alert responses                                                                                                                   |
| `resolveProjectId`                    | Lets create, list and test sends omit `projectId` when the resource belongs to one project (`resolveAlertProjectId`)                                |
| `getTelemetryEvent`                   | Maps alert create, update and delete to the provider's own PostHog event                                                                            |
| `sendsAlertDescription`               | Puts the alert's description in notifications and tests                                                                                             |
| `getWebhookSource`                    | Sets the webhook `source`; test sends then pass the caller's alert id                                                                               |
| `allowsOneEmailToAllRecipients`       | Accepts `sendOneEmailToAllRecipients` on email channels, so one message reaches every recipient                                                     |
| `recordDeliveryFailure`               | Called with the email recipients a run missed (see "Dispatch"); the cert-manager providers record the `alert-delivery-failed` audit event          |
| `messageResolver`                     | Lets `slack-app` edit a request message once it closes (see "Slack app messages")                                                                   |

Certificate Manager-wide (`cert-manager`) and signer (`cert-manager.signer`) alerts are scope-wide, and their
`assertPermission` requires a Certificate Manager admin (`assertCertManagerAdminAlertPermission`).

## Recipients

- **Recipients resolve at send time** (`AlertRecipientService.resolveMany`): users and groups through Access
  Control's `findPrincipalsInScopes` (against the org when `recipientPolicy.atOrgScope`), ghost users left out.
  Validation and cleanup use the same read, so a recipient that can be saved is sent to and survives cleanup. That
  read ignores project deletion, so validation and send ask `isLiveProject` (`services/helpers/pending-deletion.ts`)
  first and treat a project awaiting deletion as empty; cleanup never does, because the project can be restored.
- **Every read `resolveMany` makes goes to the primary** (`PRIMARY` in `alert-recipients/service.ts`), so a lagging
  replica never sends an alert to someone who just lost access. Pass it to any read you add there.
- **`project-members` and `project-admins` name a whole project** (the project id as `principalId`, project alerts
  only; `project-admins` only where `recipientPolicy.allowProjectAdmins`). Members are direct and group members;
  admins are direct members with an active admin role. They skip the direct-org-row check, which would drop everyone
  in a sub-org, and use `findUsersWithAcceptedOrgAccess` instead; they still need that check because project memberships
  outlive a lost org path until the org access reconcile runs. A new one goes in `PROJECT_WIDE_PRINCIPAL_TYPES` and
  gets its own case in `resolveMany`.
- **`approvers` also takes the project id as `principalId`** and reaches whoever the provider's `findApprovers` names
  for the run's targets, among the project's current members (`projectWideCandidates`), with the same org access check
  as project members: approvers come from the request, not from a name someone saved, and the named check's own-org-row
  rule would drop sub-org approvers who can approve. Dispatch calls `findApprovers` only when a directed channel names
  `approvers`, so no other alert reads it.
- **`email` recipients (`AlertPrincipalType.Email`) need `recipientPolicy.allowEmailAddresses`** and an address on
  one of the root org's verified domains (also for a sub-org's alert), checked on create, update and test sends and again at send time. An address a
  user recipient on the same channel already covers is skipped.
- **Recipient cleanup runs in the caller's transaction** (`AlertRecipientTransaction`), so it sees a removal before
  it commits; emptying a directed channel disables it. `findOutOfScopeUserRecipients` serves the group exit sweep:
  it pages recipient rows from the replica and stops at `limit` or when `budgetMs` runs out, and keeps where it stopped
  in the key store (`AlertRecipientSweepCursorCache`) so the next run carries on from there instead of rechecking the
  same leading rows.

## Stores

- Every fetch reads the replica by default; a caller that acts on an empty result passes
  `{ readFrom: ReadFrom.Primary }`. Inside a transaction the stores run on the caller's connection. A store never
  opens a transaction.
- `AlertStore.create` throws `StateConflictError` on the unique index, which the services answer with "An alert for
  this resource and event already exists".
- The `(resourceType, resourceId)` index on `alerts` keeps the unscoped reaps off a sequential scan; owners that delete
  in bulk depend on it.

## Declared exceptions

- **Code under `src/services/` and `src/ee/services/` brings Alerting into its Knex transaction**
  (`alertLifecycleService.within(sealKnexTransaction(tx))`, `alertRecipientService.within(...)`), so a reap or a
  recipient cleanup commits with the delete it follows. `TAlertLifecycleTransaction` and `TAlertRecipientTransaction`
  make no KMS or network call: they run Alerting's stores and Access Control's `within(tx)` reads on the caller's
  connection, and anything that needs KMS is done by a `prepare*` method before the transaction.
- **Machine Identities brings Alerting into its identity delete** (`IdentityLifecycle.delete` calls
  `alertLifecycleService.within(tx).deleteAlertsForDeletedResource` for the `identity.authentication` resource type),
  so the reap commits or rolls back with the identity row and its revocation marker. It is the one domain that joins
  Alerting this way; the same no-KMS, no-network guarantee applies.
- `alert_channels.workflowIntegrationId` keeps its foreign key onto `workflow_integrations` (`ON DELETE SET NULL`).

## Tests

`ce/testing/build-alerting.ts` builds the real module over in-memory stores and Access Control, with fake clients, KMS,
mailer, queue and cron. The `*-store-contract.ts` files run against both the in-memory and Postgres stores
(`ce/data-access/*.integration-test.ts`). Code outside the domain uses `FakeAlertLifecycleService` and
`FakeAlertRecipientService`.
