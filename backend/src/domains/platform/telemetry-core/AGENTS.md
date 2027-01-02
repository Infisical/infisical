# Telemetry Core domain

Product analytics (PostHog) and sign-up marketing (Loops, HubSpot): what every domain records through. The scheduled
reports that read other domains are the Telemetry Reporting domain (`platform/telemetry-reporting/`). OpenTelemetry
metrics are separate, in `src/lib/telemetry/metrics.ts`.

## Recording

- **Record with `telemetryService.record(event)`**, or from a route through `domainTelemetryRecorder`
  (`server/lib/telemetry.ts`), which resolves who acted. It waits only for Redis, never for PostHog. Call it after your
  transaction commits.
- **The catalog owns its payloads.** `ce/models/catalog/` holds every event's properties with no imports from other
  modules: another module's enum becomes a string-literal union with every value, so a new value fails the type check
  until the catalog lists it. `src/domains/telemetry-catalog.test.ts` pins the unions to the enums: update the catalog
  deliberately, never the test. Event names are in `src/lib/telemetry/telemetry-event-type.ts`.
- **Never rename an event, a property, a Redis key or a cron.** Dashboards query the names, and pods of the previous
  release share the keys and crons during a rolling deploy.
- **Use `isInfisicalCloud` (`INFISICAL_CLOUD`), never `isCloud`.** `isCloud` means "has a License Server key", which a
  dedicated instance also has.
- **Only this domain creates PostHog clients** (`ce/clients/posthog/`). Each way of sending has its own: the shared one
  for live events, one per range for aggregated events, one per run for `setForOrgsOrThrow`, and one that sends at once
  for instance stats.

## Aggregated events

Events in `AGGREGATED_EVENT_TYPES` are buffered in Redis and rolled up by the `telemetry-aggregated-events` cron every
10 minutes, one Redis stream per shard (event type and bucket): `telemetry-agg-stream:<event>:<bucket>`, 30 buckets by
hash of `distinctId`.

- **Never discover buffered events by key pattern.** Shards are reached through `AggregationShard.allOf`; a keyspace
  scan costs more than a minute of Redis CPU per run.
- **A `distinctId` always hashes to the same bucket**, or it produces one aggregated event per shard.
- **A shard is folded as it is read, never collected.** `RangeReader` pages through the stream, counts byte-identical
  payloads, and folds each distinct one once for all its occurrences. Anything added to `EventAggregate.fold` has to
  scale by `occurrences`. Keep its page size, yield interval and held payloads small: the worker runs other jobs.
- **A range is published under ids derived from it.** The range's last id is stored before publishing
  (`markPublishing`) and cleared after the trim. A run that finds one publishes exactly that range again, so the events
  carry the same `uuid` and PostHog drops them as duplicates (eventually, and only when the timestamp falls on the same
  UTC day). Never fold an interrupted range into a larger one, and keep `uuid` and `timestamp` a function of the stream
  key, range end and group.
- **Each range gets a client of its own** (`createForRange`), so every `error` it reports belongs to that range. Keep
  `flushInterval` 0 so a dropped client leaves no timer, and `flushAt` at `maxBatchSize`: the SDK raises `maxBatchSize`
  to `flushAt`, so a larger `flushAt` means one huge request. Its `maxQueueSize` has to hold a whole range, because the
  SDK's queue drops the oldest on overflow: raise it with `RANGE_MAX_ENTRIES`. Don't switch to `captureImmediate`, which
  sends one request per event and swallows errors.
- **A resolved `flush()` doesn't prove delivery.** The SDK also sends by itself once a batch is queued, and only logs a
  batch PostHog refuses there. `RangePublisher` listens to the client's `error` event, and the range isn't trimmed after
  one fires. `capture()` also enqueues asynchronously, so a flush in the same tick sends nothing.
  `ce/posthog-delivery.test.ts` guards both with the real SDK; a fake client can't.
- **A refused range stops only its own shard.** The others keep draining, and `publishBufferedEvents` rejects at the
  end so the cron retries. `AggregationRun` stops starting ranges at the deadline and after several refusals in a row,
  which means PostHog itself is down. Every shard still gets its age trim and expiry refresh.
- **Only a range PostHog rejects as invalid is dropped early.** A refusal counts against a range only when every error
  was a 4xx other than 408 and 429 and the same run delivered other ranges. Counting anything else would delete what
  the retention window is meant to keep.
- **A range never outlasts its run.** `flush()` has no time limit, so the publisher stops waiting shortly after the
  deadline. That grace has to stay under the cron's margin before its next fire. The range marker is cleared only if it
  is still this range's, because a late run may find a later run's recorded there.
- **Two drops are only visible as warnings:** PostHog discards an event over 1 MB with a 200, and Redis drops a full
  shard's oldest entries at write time.

### Changing what is aggregated

- Removing an event type, lowering the bucket count, or a rollback orphans live shards, and their expiry drops what
  they hold. To stop aggregating a type cleanly, stop sending it and keep it in `AGGREGATED_EVENT_TYPES` for one release.
- A shard's expiry has to stay above the 60-minute retention, and the cron interval below it.
- Every limit emits a `recordProductAnalytics*Metric`, labelled by event type only. Read them before changing one; the
  operator view is `docs/self-hosting/guides/monitoring-telemetry.mdx`.

## Declared exceptions

- `emailDomainService` comes from Organizations EE, so its type is declared in `services/dependencies.ts`.
- `currentOrgName` reads the request context for the domain: `server/app.ts` passes it to `createDomains`, because
  domains can't import it.
- The module takes its PostHog client factory as an optional dependency, which only tests pass.
