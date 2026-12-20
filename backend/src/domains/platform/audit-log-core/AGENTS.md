# Audit Log Core domain

Writing audit logs: what every domain records through. Storing, reading and streaming them is the Audit Log Storage
domain (`platform/audit-log-storage/`), which drains the buffer through `auditLogDrainBuffer`.

Two pieces, split by who calls them, like Events:

- `auditLogRecorderService: TAuditLogRecorderService` (`ce/`) is what every domain takes to record.
  - `record(actor, { event, projectId? })` decides and appends. At most once: a failure is logged and counted
    (`infisical.audit_log.dropped.count`), never thrown, so it can't fail the caller's request.
  - `recordOrThrow` throws instead, for a caller that retries.
  - `recordResolved` is for the legacy adapter only (`ee/services/audit-log/audit-log-queue.ts`), which resolves
    the org, project and settings itself.
- `auditLogDrainBuffer: TAuditLogDrainBuffer` is the buffer's drain side (collect, trim, the drain lock), for Audit
  Log Storage's ingestion only.

## Recording

- **The recorder looks nothing up itself.** The plan's retention, the project's name and retention, and the
  event-class switches come from the actor context's `audit` key (`TActorAuditConfig` in `domains/lib/actor-context`),
  which the top level fills in (`server/lib/actor-context-builder.ts` over `server/lib/audit-config-source.ts`). It
  loads on first use and remembers the answer for the context's life. A caller passes only the event and, for a
  project event, the project id.
- **The decision is one model.** `AuditLogPolicy` says whether an event is kept (the plan keeps logs, and a
  switchable class is on) and until when (the project's retention within the plan's, capped at 2100-01-01 for
  ClickHouse). `AuditLogEntry.create` returns `null` for a dropped event. Management and data-access events never read
  the switches.
- **A project id from another org is refused** (counted as `recording_refused`), so a wrong id can't write into
  another tenant's log. So is a hard-deleted project's; a soft-deleted one still resolves, so a deletion is logged
  under its project. The legacy adapter, which has the org from the request, still records a hard-deleted project's
  logs, under the plan's retention.
- **Record after your transaction commits**, outside `run`: an entry for a write that rolled back is a false record,
  and appending is a Redis call.
- **The catalog owns its payloads.** `ce/models/catalog/` holds every event's metadata type with no imports from
  other modules: enums become string-literal unions with every value (so a new enum value fails compilation at the
  call site until the catalog lists it), and DTOs become snapshot types. A change to a service's DTO must never
  change what audit logs and log streams store. `ce/models/event-type.ts` and `event-class.ts` are the vocabulary.

## Declared exceptions

- **The audit configuration comes from legacy code at the top level.** `AuditConfigSource` reads the plan, the
  project (from the request context when the request resolved access to it, `findAccessedProjectAuditConfig`, else
  a primary read; never cached, so a retention change applies to the next log) and the event-class switches from
  Audit Log Storage's `TAuditRecordingSettingsService`. No domain takes them; only that file changes when the plan and
  retention move to their owners.
- **Shapes that aren't one-field-per-property models:** `AuditLogActor` wraps its record, a union with a different
  metadata shape per actor type. `models/event-type.ts`, `event-class.ts` and `catalog/` are the event vocabulary
  (enums, the class tables, payload types), like `models/permissions/` elsewhere. `AuditLogBuffer` is neither a store
  nor a cache: a Redis stream Audit Log Storage's ingestion drains.
- **`AuditLogPolicy.MAX_PROJECT_RETENTION_DAYS` came from EE code.** It sits on the CE policy next to `isWithinPlan`,
  the plan retention check every project route uses, because those routes bound `auditLogsRetentionDays` with it and
  CE never imports EE.
- **Collapsed recording and permission-denied recording stay legacy** (`audit-log-service.ts`) and go through the
  adapter.

## Testing

- Unit: models, the recorder (`testing/build-audit-log.ts`), the buffer contract on `InMemoryKeyStore`, and the
  top-level `server/lib/*` pieces.
- `src/ee/services/audit-log/audit-log-catalog.test.ts` pins the catalog to its producers at compile time: every
  enum literal union equals its source enum, and every snapshot type accepts the type it replaced. A failure there
  means a producer changed: update the catalog deliberately.
- Integration (`*.integration-test.ts`): the buffer contract on a real Redis (`setupRedis`).
- Blackbox: `tests/suites/secretmanager/auditlogs/` and `tests/suites/auditlog/` cover recording, retention, settings
  and stream delivery end to end.
