# Audit Log Streams domain

Everything organization-facing about audit logs after they are recorded: ingestion from Audit Log Core's buffer into
Postgres or ClickHouse, reads (the audit log pages, insights, audit reports, the MCP server), the event-class settings,
storage upkeep (the daily prune and the Postgres volume alert), the AI filter, and log streams with their delivery and
failure alert. It owns `audit_logs`, the ClickHouse table, `audit_log_settings`, `audit_log_streams` and
`audit_log_stream_outbox`, and the routes over them. Enterprise only (`ee/`); `ce/` holds only the contracts
other domains implement or call.

## Reads and settings

- **Read only through `auditLogQueryService` or `auditLogAnalyticsService`.** Both read the one store ingestion writes
  to, so a reader elsewhere can't go silently empty on a ClickHouse instance. Org-wide counts read ClickHouse whenever
  it is configured; callers check `supportsOrgWideCounts()` first.
- A project's logs go through its product's `TProjectAuditLogView` (`productAuditLogViews`, filled by `domains.ts`:
  PAM's), and every other project type gets `StandardProjectAuditLogViewService`. The certificate filter is Cert Manager's
  `TAuditLogFilterResolver`.
- Recording reads the event-class switches through `TAuditRecordingSettingsService` (re-exported from `domains.ts`),
  which `server/lib/audit-config-source.ts` and `recordPermissionDenied` take. Its cache keys and TTL are shared with
  the previous release's pods.

## Frozen for rolling deploys

Pods of the previous release use all of these during a deploy, so never rename them or change their format:

- Ingestion: the Redis stream `audit-log-stream`, the drain lock `audit-log-ingest:consumer-lock`, the queue
  `audit-log-clickhouse-batch` and its scheduler `jsv1:audit-log-clickhouse-batch` (every 5s, armed only on
  general-worker pods), and the buffered entry's JSON (`TAuditLogEntryRecord`: fields may be added, never renamed or
  removed).
- Stream flush: the queue `audit-log-stream-outbox`, its job `audit-log-stream-flush` with job id `flush-<streamId>`
  (`StreamDeliveryQueues`), and the debounce key `audit-log-stream:<streamId>:flush-debounce`.
- Crons: `audit-log-stream-outbox-stale-claim-sweeper`, `audit-log-stream-outbox-cleanup` and
  `daily-audit-log-cleanup`.
- Settings: the cache keys `audit-log-settings-org-<orgId>` and `audit-log-settings-project-<orgId>-<projectId>`, and
  the advisory lock `audit-log-settings-update:<scopeId>`.
- Volume alert: the key `audit-log-migration-alert-last-row-count`.
- Failure alert: the event `audit-log.stream.delivery-failed` and the alert resource type `audit-log.stream`.
- Telemetry: the dedup key `telemetry-audit-logs-viewed:<orgId>:<distinctId>`.

## Ingestion

- A failed store or delivery leaves the buffer untrimmed; the next drain retries the same batch. Storage is
  idempotent on `id` (Postgres `ON CONFLICT DO NOTHING`, ClickHouse `ReplacingMergeTree`), and consumers must be too.
  A corrupt entry, or one without `orgId`/`expiresAt`, is skipped and trimmed.
- **One row must never hold back a batch.** A row the storage or a consumer can never take fails every retry, and
  nothing queued behind it is stored or streamed. So `toAuditLogRow` cuts what a request controls to what everything
  downstream can take: the text columns a request fills (`ipAddress`, `userAgent`, `projectId`, `projectName`) to the
  width of Postgres' `varchar(255)`, and metadata to `MAX_PAYLOAD_DEPTH` levels of nesting, because serializing a
  payload nested a few thousand levels deep overflows the stack in the database driver or a consumer. Give a new text
  column a request can fill the same cut. A consumer must take every row `toAuditLogRow` can produce.
- `DISABLE_POSTGRES_AUDIT_LOG_STORAGE` is read per batch from Instance Config Core. With it on, nothing is stored in
  Postgres but consumers still receive the batch, so log streams keep working.
- **Consumers** (`TAuditLogConsumer`) receive each stored batch. Push, not pull: storing and delivering are retried
  together, and consumers can't read `audit_logs` because it may not be written. The module wires the only one, the
  log streams' `StreamEventService`, and only while `AUDIT_LOG_STREAMS_ENABLED` is on.

## AI filter

- `auditLogAiFilterService` turns a question in plain English into an audit log filter with the org's AI model
  (`POST /api/v1/organization/audit-logs/generate-filter`, `ee/router/audit-log-ai-filter-router.ts`). Only org audit
  logs and Secrets Management projects can be asked about. It names an actor only when the question matches exactly
  one member, and checks Member read itself before it searches users.
- Its ports, filled by `domains.ts`: User Accounts' `userService.searchOrgUserMembers` (whole service),
  `TOrgIdentitySearch` (Org Management's `identityOrgMembershipService`), `TProjectIdentitySearch` (Project
  Management's `identityProjectMembershipService`) and `TProjectEnvironments` (Secrets' `secretsEnvironmentService`).
  The identity ports check identity read themselves; a refusal or a missing identity means no match.
- The system prompt is cached, so keep it static: it lists `AuditLogFilter.SECRET_EVENT_TYPES` in order, and the
  question and the project's environments go into the prompt through `UntrustedData`.

## Declared exceptions

- **EE only, with a types-only `ce/`.** `ce/` holds only the contracts another domain implements or calls (PAM's
  project view and stream activity policy, Cert Manager's filter resolver) and the types they reference. Everything
  else is in `ee/`, including the types legacy code reads through `domains.ts`, so the contracts build in CE while
  the working code stays EE.
- **`StreamFilters` wraps its record** (deep-frozen) instead of one field per property: it is the stream's stored
  `filters` JSON, which old pods read too, so a write must put back exactly what was read (`null`, `{}` and a missing
  key stay distinct).
- **`ce/models/stream-event-payload.ts` is a bare type in `models/`**: `ee/models/stream-delivery.ts` needs it, models
  import only models, and `ce/` cannot import `ee/`, so a `ce/` model file is the one place both sides can reach.

## Testing

- Unit: models, every store contract (`ee/testing/*-store-contract.ts`) on its in-memory twin, and the services on
  in-memory stores.
- Integration (`*.integration-test.ts`): the same store contracts on Postgres (`ee/data-access/`), so a read the
  twin answers is checked against real rows; the settings lock holding off the previous release's pods; ingestion
  into real `audit_logs`, including a failed insert leaving the buffer untrimmed, and oversized text and deep nesting
  not holding back a batch; and stream delivery (`ee/services/stream-delivery/service.integration-test.ts`): the
  drop committing first, then the failing flag and the delivery-failed event together in a transaction of their own,
  once however many workers race.
