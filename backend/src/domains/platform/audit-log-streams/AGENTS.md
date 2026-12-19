# Audit Log Streams domain

Everything organization-facing about audit logs after they are recorded: ingestion from Audit Log Core's buffer into
Postgres or ClickHouse, and log streams. Enterprise only (`ee/`); `ce/` holds the contracts products implement.

## Ingestion

- **Frozen for rolling deploys:** the Redis stream `audit-log-stream`, the drain lock
  `audit-log-ingest:consumer-lock`, the queue `audit-log-clickhouse-batch` and its scheduler
  `jsv1:audit-log-clickhouse-batch` (every 5s, armed only on general-worker pods), and the buffered entry's JSON
  (`TAuditLogEntryRecord`: fields may be added, never renamed or removed). Old pods append to and drain the same
  stream.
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
  together, and consumers can't read `audit_logs` because it may not be written.

## Declared exceptions

- **The legacy log stream outbox registers as a consumer** (`registerConsumer`, sealed by `start()`), because it is
  built in `routes/index.ts` after the domains. `registerConsumer` goes away when this domain's own stream delivery
  replaces the outbox.
- **Ingestion writes `audit_logs`; legacy code still reads it** (`audit-log-dal.ts`, `audit-log-clickhouse-dal.ts`:
  listing, insights, the daily prune) until the query path moves here.
- **Ingestion starts from `routes/index.ts`, not `main()`**: `start()` seals the consumers, and the legacy outbox
  registers there. It moves to `main()` with the outbox.

- **`StreamFilters` wraps its record** (deep-frozen) instead of one field per property: it is the stream's stored
  `filters` JSON, which old pods read too, so a write must put back exactly what was read (`null`, `{}` and a missing
  key stay distinct).

## Testing

- Unit: models, the stream store contract on its in-memory twin, and ingestion on an in-memory writer.
- Integration (`*.integration-test.ts`): the store contracts (`ee/testing/audit-log-store-contract.ts`,
  `audit-log-stream-store-contract.ts`) on Postgres, and ingestion into real `audit_logs`, including a failed insert
  leaving the buffer untrimmed, and oversized text and deep nesting not holding back a batch.
