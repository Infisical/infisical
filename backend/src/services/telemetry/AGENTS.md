# PostHog aggregated events

Events in `POSTHOG_AGGREGATED_EVENTS` are buffered in Redis and rolled up by the `TelemetryAggregatedEvents`
cron every 10 minutes, one Redis stream per (event type, bucket): `telemetry-agg-stream:<event>:<bucket>`,
30 buckets by hash of `distinctId`.

- **Never discover buffered events by key pattern.** Shards are reached by iterating the event list x
  buckets; a keyspace scan per run cost about 73s of Redis CPU every 10 minutes in the old layout.
- **A `distinctId` always hashes to the same bucket**, or it produces one aggregated event per shard.
- **A shard is folded as it is read, never collected.** `foldShardEvents` pages through the stream, counts
  byte-identical payloads, and parses and folds each distinct one once for all its occurrences. Anything added
  to the fold has to scale by `occurrences`. Keep the page size, `TELEMETRY_YIELD_EVERY` and
  `TELEMETRY_DISTINCT_PAYLOADS_HELD` small: they bound how long the drain holds the event loop and what it keeps
  in memory, and the worker runs other jobs.
- **A range is published under ids derived from it.** `drainShardRange` stores the range's last id
  (`telemetry-agg-publishing:<event>:<bucket>`) before publishing and clears it after the trim. A run that finds
  one publishes exactly that range again, so the events carry the same `uuid` and PostHog drops them as
  duplicates (eventually, and only when the timestamp falls on the same UTC day). Never fold an interrupted
  range into a larger one, and keep `uuid` and `timestamp` a function of the stream key, range end and group.
- **The run stops itself.** It stops draining at `deadlineAt` (set by the cron handler, short of the handler
  timeout and of the next fire, because a timed-out run is not retried and two runs draining one shard publish
  it twice) and on the first batch PostHog refuses. In the second case `processAggregatedEvents` rejects, which
  is what makes the cron retry. Either way every shard still gets its age trim and expiry refresh.
- **A resolved `flush()` doesn't prove delivery.** The SDK also sends by itself once 20 events are queued, drops
  a batch PostHog refuses there and only logs it, so the awaited `flush()` finds nothing left and resolves. The
  run listens to the client's `error` event and no shard is trimmed after one fires.
- **A range never outlasts its run.** `flush()` has no time limit, so `flushBeforeRunEnds` stops waiting
  `TELEMETRY_FLUSH_GRACE_MS` after `deadlineAt` and fails the run with the shard untrimmed. Keep that grace under
  the cron's margin before the next fire. The range marker is cleared with `deleteItemIfValue`, never a plain
  delete, because a late run may find a later run's range recorded there.
- **Trim a shard only after `flush()` delivers.** `capture()` enqueues asynchronously, so the drain yields a
  macrotask (`settleCapturedEvents`) before `flush()`, otherwise flush sends nothing and the trim loses the
  batch. `telemetry-posthog-delivery.test.ts` guards this with a real client; a mocked client cannot.
- **The PostHog queue evicts the oldest on overflow**, so the client gets `maxQueueSize` = collect ceiling
  x `BUCKET_CONCURRENCY`. Do not switch to `captureImmediate` (one request per event, swallows errors).
  The ceiling and `BUCKET_CONCURRENCY` multiply into that queue size, so raise neither casually. A shard
  holding more than the ceiling is drained in several ranges, each flushed before the next is read.
- **Uploads, not parsing, are most of a run.** The SDK sends one request at a time, so the client gets
  `maxBatchSize` 1,000 (its default is 100), and the shards drained together share each `flush()`. Fewer shards
  per round, or a smaller batch, means more round trips to PostHog and a proportionally longer run.
- **Two drops nobody reports are only visible as warnings.** PostHog discards an event over 1 MB with a 200, so
  `publishAggregatedEvents` warns at 512 KB. Redis drops the oldest entries of a full shard at write time, so
  `processBucketEvents` warns when a shard held `MAXLEN` entries, counting what it published plus the `XLEN` of
  what is left, so a run that publishes nothing still warns. Only shards that hit the ceiling or were not drained
  pay for that `XLEN`.
- **Two bounds per shard:** `MAXLEN ~` 100k on write, and a 60-minute age trim at the top of every cron
  run, outside the drain's error scope so a failing publish still ages entries out. Retention is how long a
  PostHog outage can last before events are lost, paid for in Redis memory while it lasts.
- **Every shard has a 2-hour `EXPIRE`**, set in the `XADD`'s `MULTI` and refreshed each run, to reap shards
  the cron stops visiting. It must stay above the 60-minute retention, and the cron interval below it.
- **Removing an event type, lowering the bucket count, or a rollback orphans live shards**; the TTL drops
  their entries. To hand off an event type cleanly, keep it in the list for one release.
- All four limits emit `recordProductAnalytics*Metric` (labelled by event type only). Read them before
  changing a limit; the operator view is `docs/self-hosting/guides/monitoring-telemetry.mdx`.
