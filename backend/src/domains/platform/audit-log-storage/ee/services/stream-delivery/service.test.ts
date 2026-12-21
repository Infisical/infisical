import { describe, expect, test, vi } from "vitest";

import type { TDomainQueue } from "@app/domains/lib/jobs";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { logger } from "@app/lib/logger";

import type { TStreamEventPayload } from "../../../ce/services/dependencies";
import { StreamFlushDebounceCache } from "../../data-access/stream-flush-debounce-cache";
import { AuditLogStream, LogProvider, StreamMode } from "../../models/audit-log-stream";
import { StreamDelivery, StreamDeliveryStatus } from "../../models/stream-delivery";
import { TStreamFiltersRecord } from "../../models/stream-filters";
import { buildAuditLogStreamStores } from "../../testing/build-audit-log-storage";
import { FakeAuditStreamActivityPolicy } from "../../testing/fake-audit-stream-activity-policy";
import { FakeLogStreamProviderClient } from "../../testing/fake-log-stream-provider-client";
import { FakeStreamCredentialCipher } from "../../testing/fake-stream-credential-cipher";
import { FakeStreamDeliveryMetrics } from "../../testing/fake-stream-delivery-metrics";
import { AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT } from "../helpers/stream-delivery-events";
import { StreamFlushQueue } from "../helpers/stream-flush-queue";
import { StreamDeliveryService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const MINUTE_MS = 60_000;
const CREDENTIALS = { url: "https://logs.example.com" };

const setup = () => {
  const { auditLogStreamStore, streamDeliveryStore, transactionRunner } = buildAuditLogStreamStores();
  const clients = Object.fromEntries(
    Object.values(LogProvider).map((provider) => [
      provider,
      new FakeLogStreamProviderClient(
        provider,
        { maxLogs: 2, maxBytes: 1_000_000 },
        { supportsSingle: provider === LogProvider.Custom }
      )
    ])
  ) as Record<LogProvider, FakeLogStreamProviderClient>;
  const cipher = new FakeStreamCredentialCipher();
  const eventEmitter = new FakeEventEmitterService();
  const queue = new FakeQueue();
  const metrics = new FakeStreamDeliveryMetrics();
  const service = new StreamDeliveryService(
    auditLogStreamStore,
    streamDeliveryStore,
    transactionRunner,
    clients,
    cipher,
    new FakeAuditStreamActivityPolicy(),
    eventEmitter,
    new StreamFlushQueue(new StreamFlushDebounceCache(new InMemoryKeyStore()), queue as unknown as TDomainQueue),
    metrics
  );

  const addStream = async (
    {
      provider = LogProvider.Datadog,
      filters = null,
      streamMode
    }: { provider?: LogProvider; filters?: TStreamFiltersRecord | null; streamMode?: StreamMode } = {},
    orgId = "org-a"
  ) => {
    const encryptedCredentials = Buffer.from(JSON.stringify(CREDENTIALS));
    const stream = await auditLogStreamStore.insert(
      AuditLogStream.create({ orgId, provider, encryptedCredentials, filters })
    );
    if (!streamMode) return stream;
    return (await auditLogStreamStore.update(
      stream.reconfigure({ encryptedCredentials, streamMode })
    )) as AuditLogStream;
  };
  const enqueue = (stream: AuditLogStream, payloads: TStreamEventPayload[]) =>
    streamDeliveryStore.insertMany(payloads.map((payload) => ({ streamId: stream.id, orgId: stream.orgId, payload })));
  const rows = (stream: AuditLogStream) => streamDeliveryStore.all(stream.id);
  const setAttempts = (stream: AuditLogStream, attempts: number) =>
    rows(stream).forEach((row) => streamDeliveryStore.patch(row.id, { attempts }));
  const drain = (stream: AuditLogStream) =>
    service.runFlushJob({ streamId: stream.id, orgId: stream.orgId, provider: stream.provider });
  const findStream = async (stream: AuditLogStream) =>
    (await auditLogStreamStore.findById(stream.id)) as AuditLogStream;

  return {
    service,
    auditLogStreamStore,
    streamDeliveryStore,
    clients,
    cipher,
    eventEmitter,
    queue,
    metrics,
    addStream,
    enqueue,
    rows,
    setAttempts,
    drain,
    findStream
  };
};

const log = (id: string, extra: Record<string, unknown> = {}): TStreamEventPayload => ({
  id,
  createdAt: "2026-11-19T10:00:00.000Z",
  eventType: "create-secret",
  ...extra
});

const activity = (id: string, eventType = "activity-command") =>
  log(id, { eventType, eventMetadata: { command: "ls", output: "secret.txt" } });

const logs = (count: number) => Array.from({ length: count }, (_, index) => log(`log-${index}`));

describe("StreamDeliveryService.runFlushJob", () => {
  test("should deliver due rows in chunks of the provider's batch limit and keep them as delivered", async () => {
    // Setup
    const { clients, addStream, enqueue, rows, drain, metrics } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(3));

    // Action
    await drain(stream);

    // Assert
    expect(clients.datadog.batches.map(({ events }) => events.map((event) => event.id))).toEqual([
      ["log-0", "log-1"],
      ["log-2"]
    ]);
    expect(clients.datadog.batches[0].credentials).toEqual(CREDENTIALS);
    expect(rows(stream).map((row) => row.status)).toEqual(Array(3).fill(StreamDeliveryStatus.Delivered));
    expect(metrics.deliveries.map(({ provider, outcome }) => ({ provider, outcome }))).toEqual([
      { provider: "datadog", outcome: "success" },
      { provider: "datadog", outcome: "success" }
    ]);
  });

  test("should retry the rows after a backoff when the provider refuses the batch", async () => {
    // Setup
    const { clients, addStream, enqueue, rows, drain, metrics, eventEmitter } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(1));
    clients.datadog.failWith = new Error("connection refused");

    // Action
    await drain(stream);

    // Assert
    const [row] = rows(stream);
    expect(row.status).toBe(StreamDeliveryStatus.Retry);
    expect(row.attempts).toBe(1);
    expect(row.nextRetryAt.getTime()).toBeGreaterThan(Date.now() + 25_000);
    expect(metrics.deliveries).toEqual([expect.objectContaining({ provider: "datadog", outcome: "failure" })]);
    expect(eventEmitter.emitted).toEqual([]);
  });

  test("should drop rows on their last attempt, flag the stream failing and alert once", async () => {
    // Setup
    const { clients, addStream, enqueue, rows, setAttempts, drain, findStream, metrics, eventEmitter } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(2));
    setAttempts(stream, 4);
    clients.datadog.failWith = new Error("connection refused");

    // Action
    await drain(stream);

    // Assert
    expect(rows(stream)).toEqual([]);
    const flagged = await findStream(stream);
    expect(flagged.failingSince).toBeInstanceOf(Date);
    expect(flagged.lastDeliveryError).toBe("connection refused");
    expect(metrics.dropped).toEqual([{ streamId: stream.id, provider: "datadog", count: 2 }]);
    expect(eventEmitter.emittedInTransaction).toHaveLength(1);
    expect(eventEmitter.emitted.map(({ type, data }) => ({ type, data }))).toEqual([
      {
        type: AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
        data: {
          orgId: "org-a",
          projectId: null,
          resourceType: "audit-log.stream",
          resourceId: null,
          targetIds: [stream.id],
          provider: "datadog",
          errorMessage: "connection refused",
          droppedCount: 2,
          failingSince: flagged.failingSince?.toISOString()
        }
      }
    ]);
  });

  test("should not alert again while the stream stays down", async () => {
    // Setup
    const { clients, addStream, enqueue, setAttempts, drain, findStream, eventEmitter } = setup();
    const stream = await addStream();
    clients.datadog.failWith = new Error("connection refused");
    await enqueue(stream, logs(1));
    setAttempts(stream, 4);
    await drain(stream);
    await enqueue(stream, [log("later")]);
    setAttempts(stream, 4);
    clients.datadog.failWith = new Error("timeout");

    // Action
    await drain(stream);

    // Assert
    expect(eventEmitter.emitted).toHaveLength(1);
    expect((await findStream(stream)).lastDeliveryError).toBe("timeout");
  });

  test("should bound the error message the alert and the stream carry", async () => {
    // Setup
    const { clients, addStream, enqueue, setAttempts, drain, findStream, eventEmitter } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(1));
    setAttempts(stream, 4);
    clients.datadog.failWith = new Error("x".repeat(600));

    // Action
    await drain(stream);

    // Assert
    expect((eventEmitter.emitted[0].data as { errorMessage: string }).errorMessage).toHaveLength(500);
    expect((await findStream(stream)).lastDeliveryError).toHaveLength(500);
  });

  test("should roll back the drop with the flag when the alert can't be emitted", async () => {
    // Setup
    const { clients, addStream, enqueue, rows, setAttempts, drain, findStream, metrics, eventEmitter } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(1));
    setAttempts(stream, 4);
    clients.datadog.failWith = new Error("connection refused");
    eventEmitter.within = () => ({
      emit: async () => {
        throw new Error("outbox unavailable");
      }
    });

    // Action
    const result = drain(stream);

    // Assert
    await expect(result).rejects.toThrow("outbox unavailable");
    expect(rows(stream)).toHaveLength(1);
    expect((await findStream(stream)).failingSince).toBeNull();
    expect(metrics.dropped).toEqual([]);
  });

  test("should clear the failing flag after a clean batch", async () => {
    // Setup
    const { auditLogStreamStore, addStream, enqueue, drain, findStream } = setup();
    const stream = await addStream();
    await auditLogStreamStore.markFailing({ streamId: stream.id, errorMessage: "connection refused" });
    await enqueue(stream, logs(1));

    // Action
    await drain(stream);

    // Assert
    const recovered = await findStream(stream);
    expect(recovered.failingSince).toBeNull();
    expect(recovered.lastDeliveryError).toBeNull();
  });

  test("should deliver the chunks that succeed and retry only the one that failed, keeping the failing flag", async () => {
    // Setup
    const { auditLogStreamStore, clients, addStream, enqueue, rows, drain, findStream } = setup();
    const stream = await addStream();
    await auditLogStreamStore.markFailing({ streamId: stream.id, errorMessage: "connection refused" });
    await enqueue(stream, logs(3));
    clients.datadog.sendBatch = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("timeout"));

    // Action
    await drain(stream);

    // Assert
    expect(rows(stream).map((row) => [row.auditLogId, row.status])).toEqual([
      ["log-0", StreamDeliveryStatus.Delivered],
      ["log-1", StreamDeliveryStatus.Delivered],
      ["log-2", StreamDeliveryStatus.Retry]
    ]);
    expect((await findStream(stream)).failingSince).toBeInstanceOf(Date);
  });

  test("should draw a longer backoff for rows that failed more often", async () => {
    // Setup
    const { streamDeliveryStore, clients, addStream, enqueue, rows, drain } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(2));
    streamDeliveryStore.patch(rows(stream)[1].id, { attempts: 3 });
    clients.datadog.failWith = new Error("timeout");
    const before = Date.now();

    // Action
    await drain(stream);

    // Assert
    const [fresh, retried] = rows(stream).map((row) => row.nextRetryAt.getTime() - before);
    expect(fresh).toBeGreaterThanOrEqual(30_000);
    expect(fresh).toBeLessThan(46_000);
    expect(retried).toBeGreaterThanOrEqual(240_000);
    expect(retried).toBeLessThan(271_000);
  });

  test("should claim batch after batch while they succeed", async () => {
    // Setup
    const { cipher, addStream, enqueue, rows, drain } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(501));

    // Action
    await drain(stream);

    // Assert
    expect(rows(stream).every((row) => row.status === StreamDeliveryStatus.Delivered)).toBe(true);
    expect(cipher.decrypts).toBe(1);
  });

  test("should stop after a batch with a failure instead of claiming the next", async () => {
    // Setup
    const { clients, addStream, enqueue, rows, drain } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(501));
    clients.datadog.failWith = new Error("timeout");

    // Action
    await drain(stream);

    // Assert
    const statuses = rows(stream).map((row) => row.status);
    expect(statuses.filter((status) => status === StreamDeliveryStatus.Retry)).toHaveLength(500);
    expect(statuses.filter((status) => status === StreamDeliveryStatus.Pending)).toHaveLength(1);
  });

  test("should send nothing and leave the rows when the stream was deleted", async () => {
    // Setup
    const { auditLogStreamStore, clients, addStream, enqueue, rows, drain } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(1));
    await auditLogStreamStore.deleteById(stream.id);

    // Action
    await drain(stream);

    // Assert
    expect(clients.datadog.batches).toEqual([]);
    expect(rows(stream).map((row) => row.status)).toEqual([StreamDeliveryStatus.Pending]);
  });

  test("should send nothing for a provider it has no client for", async () => {
    // Setup
    const { service, addStream, enqueue, rows } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(1));

    // Action
    await service.runFlushJob({ streamId: stream.id, orgId: stream.orgId, provider: "unknown" });

    // Assert
    expect(rows(stream).map((row) => row.status)).toEqual([StreamDeliveryStatus.Pending]);
  });

  test("should treat credentials it can't decrypt as a failed delivery and alert with a readable reason", async () => {
    // Setup
    const { cipher, clients, addStream, enqueue, setAttempts, drain, eventEmitter } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(1));
    setAttempts(stream, 4);
    cipher.failWith = new Error("kms key unavailable");

    // Action
    await drain(stream);

    // Assert
    expect(clients.datadog.batches).toEqual([]);
    expect((eventEmitter.emitted[0].data as { errorMessage: string }).errorMessage).toBe(
      "Could not decrypt this stream's credentials. Check that the organization's KMS key is available, then update the stream's credentials."
    );
  });

  test("should use the settings saved during a job for its later batches", async () => {
    // Setup
    const { auditLogStreamStore, clients, addStream, enqueue, rows, drain } = setup();
    const stream = await addStream({ filters: { pamSessionActivity: { includeOutput: true } } });
    await enqueue(
      stream,
      Array.from({ length: 501 }, (_, index) => activity(`event-${index}`))
    );
    const sent: string[] = [];
    clients.datadog.sendBatch = async (_credentials, events) => {
      if (sent.length === 0) {
        await auditLogStreamStore.update(
          stream.reconfigure({ encryptedCredentials: stream.encryptedCredentials, filters: null })
        );
      }
      sent.push(...events.map((event) => event.id));
    };

    // Action
    await drain(stream);

    // Assert
    expect(sent).toHaveLength(500);
    expect(rows(stream).every((row) => row.status === StreamDeliveryStatus.Delivered)).toBe(true);
  });
});

describe("StreamDeliveryService.runFlushJob crashes", () => {
  test("should rethrow a crashed drain so the queue records the failed job", async () => {
    // Setup
    const { service, auditLogStreamStore, addStream, drain } = setup();
    const stream = await addStream();
    vi.spyOn(auditLogStreamStore, "findById").mockRejectedValue(new Error("database unavailable"));

    // Action
    const run = drain(stream);

    // Assert
    await expect(run).rejects.toThrow("database unavailable");
    expect(service).toBeDefined();
  });
});

describe("StreamDeliveryService.runFlushJob session activity", () => {
  test("should mark activity delivered without sending it once the stream stops receiving it", async () => {
    // Setup
    const { clients, addStream, enqueue, rows, drain } = setup();
    const stream = await addStream();
    await enqueue(stream, [activity("command")]);

    // Action
    await drain(stream);

    // Assert
    expect(clients.datadog.batches).toEqual([]);
    expect(rows(stream).map((row) => row.status)).toEqual([StreamDeliveryStatus.Delivered]);
  });

  test("should strip output once the stream stops including it", async () => {
    // Setup
    const { clients, addStream, enqueue, rows, drain } = setup();
    const stream = await addStream({ filters: { pamSessionActivity: { includeOutput: false } } });
    await enqueue(stream, [activity("command"), activity("output", "activity-output")]);

    // Action
    await drain(stream);

    // Assert
    expect(clients.datadog.batches.flatMap(({ events }) => events)).toEqual([
      { ...activity("command"), eventMetadata: { command: "ls" } }
    ]);
    expect(rows(stream).map((row) => row.status)).toEqual(Array(2).fill(StreamDeliveryStatus.Delivered));
  });

  test("should deliver activity unchanged while the stream includes output", async () => {
    // Setup
    const { clients, addStream, enqueue, drain } = setup();
    const stream = await addStream({ filters: { pamSessionActivity: { includeOutput: true } } });
    await enqueue(stream, [activity("command")]);

    // Action
    await drain(stream);

    // Assert
    expect(clients.datadog.batches.flatMap(({ events }) => events)).toEqual([activity("command")]);
  });
});

describe("StreamDeliveryService.runFlushJob single mode", () => {
  test("should send one event per request", async () => {
    // Setup
    const { clients, addStream, enqueue, rows, drain } = setup();
    const stream = await addStream({ provider: LogProvider.Custom, streamMode: StreamMode.Single });
    await enqueue(stream, logs(3));

    // Action
    await drain(stream);

    // Assert
    expect(clients.custom.batches).toEqual([]);
    expect(clients.custom.singles.map(({ event }) => event.id).sort()).toEqual(["log-0", "log-1", "log-2"]);
    expect(rows(stream).map((row) => row.status)).toEqual(Array(3).fill(StreamDeliveryStatus.Delivered));
  });

  test("should retry only the event whose send failed", async () => {
    // Setup
    const { clients, addStream, enqueue, rows, drain } = setup();
    const stream = await addStream({ provider: LogProvider.Custom, streamMode: StreamMode.Single });
    await enqueue(stream, logs(3));
    clients.custom.sendOne = async (_credentials, event) => {
      if (event.id === "log-1") throw new Error("timeout");
    };

    // Action
    await drain(stream);

    // Assert
    expect(rows(stream).map((row) => [row.auditLogId, row.status])).toEqual([
      ["log-0", StreamDeliveryStatus.Delivered],
      ["log-1", StreamDeliveryStatus.Retry],
      ["log-2", StreamDeliveryStatus.Delivered]
    ]);
  });

  test("should fail the delivery when the provider has no single delivery", async () => {
    // Setup
    const { addStream, enqueue, setAttempts, drain, eventEmitter } = setup();
    const stream = await addStream({ streamMode: StreamMode.Single });
    await enqueue(stream, logs(1));
    setAttempts(stream, 4);

    // Action
    await drain(stream);

    // Assert
    expect((eventEmitter.emitted[0].data as { errorMessage: string }).errorMessage).toBe(
      "provider 'datadog' does not support single stream mode"
    );
  });
});

describe("StreamDeliveryService.sweepStaleClaims", () => {
  const claimStale = (
    { streamDeliveryStore, rows }: Pick<ReturnType<typeof setup>, "streamDeliveryStore" | "rows">,
    stream: AuditLogStream,
    { attempts, ageMs = 11 * MINUTE_MS }: { attempts: number; ageMs?: number }
  ) =>
    rows(stream).forEach((row) =>
      streamDeliveryStore.patch(row.id, {
        status: StreamDeliveryStatus.Processing,
        lockedAt: new Date(Date.now() - ageMs),
        attempts
      })
    );

  test("should hand stale claims back for an immediate retry and wake their stream", async () => {
    // Setup
    const harness = setup();
    const { service, addStream, enqueue, rows, queue, metrics, eventEmitter } = harness;
    const stream = await addStream();
    await enqueue(stream, logs(1));
    claimStale(harness, stream, { attempts: 1 });

    // Action
    await service.sweepStaleClaims();

    // Assert
    const [row] = rows(stream);
    expect(row.status).toBe(StreamDeliveryStatus.Retry);
    expect(row.attempts).toBe(2);
    expect(row.nextRetryAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(metrics.dropped).toEqual([]);
    expect(eventEmitter.emitted).toEqual([]);
    expect(queue.jobs.map((job) => job.data)).toEqual([
      { streamId: stream.id, orgId: "org-a", provider: LogProvider.Datadog }
    ]);
  });

  test("should leave claims younger than the threshold", async () => {
    // Setup
    const harness = setup();
    const { service, addStream, enqueue, rows } = harness;
    const stream = await addStream();
    await enqueue(stream, logs(1));
    claimStale(harness, stream, { attempts: 1, ageMs: 5 * MINUTE_MS });

    // Action
    await service.sweepStaleClaims();

    // Assert
    expect(rows(stream).map((row) => row.status)).toEqual([StreamDeliveryStatus.Processing]);
  });

  test("should drop stale claims on their last attempt and alert each stream with its own count", async () => {
    // Setup
    const harness = setup();
    const { service, addStream, enqueue, rows, findStream, metrics, eventEmitter } = harness;
    const datadog = await addStream();
    const splunk = await addStream({ provider: LogProvider.Splunk }, "org-b");
    await enqueue(datadog, logs(2));
    await enqueue(splunk, logs(1));
    claimStale(harness, datadog, { attempts: 4 });
    claimStale(harness, splunk, { attempts: 4 });

    // Action
    await service.sweepStaleClaims();

    // Assert
    expect([...rows(datadog), ...rows(splunk)]).toEqual([]);
    expect(metrics.dropped).toEqual(
      expect.arrayContaining([
        { streamId: datadog.id, provider: "datadog", count: 2 },
        { streamId: splunk.id, provider: "splunk", count: 1 }
      ])
    );
    expect(eventEmitter.emitted.map(({ data }) => data)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          orgId: "org-a",
          targetIds: [datadog.id],
          droppedCount: 2,
          errorMessage: "The delivery worker stopped during the final delivery attempt."
        }),
        expect.objectContaining({ orgId: "org-b", targetIds: [splunk.id], provider: "splunk", droppedCount: 1 })
      ])
    );
    expect((await findStream(splunk)).failingSince).toBeInstanceOf(Date);
  });

  test("should count drops of a deleted stream without a provider and alert nobody", async () => {
    // Setup
    const harness = setup();
    const { service, auditLogStreamStore, addStream, enqueue, metrics, eventEmitter } = harness;
    const stream = await addStream();
    await enqueue(stream, logs(1));
    claimStale(harness, stream, { attempts: 4 });
    await auditLogStreamStore.deleteById(stream.id);

    // Action
    await service.sweepStaleClaims();

    // Assert
    expect(metrics.dropped).toEqual([{ streamId: stream.id, provider: null, count: 1 }]);
    expect(eventEmitter.emitted).toEqual([]);
  });

  test("should recover a backlog larger than one batch", async () => {
    // Setup
    const harness = setup();
    const { service, addStream, enqueue, rows } = harness;
    const stream = await addStream();
    await enqueue(stream, logs(1_500));
    claimStale(harness, stream, { attempts: 1 });

    // Action
    await service.sweepStaleClaims();

    // Assert
    expect(rows(stream).every((row) => row.status === StreamDeliveryStatus.Retry)).toBe(true);
  });

  test("should recover a backlog in batches of its own transaction, up to a cap per sweep", async () => {
    // Setup
    const { service, streamDeliveryStore } = setup();
    let next = 0;
    const lockStaleClaims = vi.spyOn(streamDeliveryStore, "lockStaleClaims").mockImplementation(async ({ limit }) =>
      Array.from({ length: limit }, () => {
        next += 1;
        return StreamDelivery.restore({
          id: String(next),
          streamId: "stream-1",
          orgId: "org-a",
          payload: log(`log-${next}`),
          attempts: 1
        });
      })
    );

    // Action
    await service.sweepStaleClaims();

    // Assert
    expect(lockStaleClaims).toHaveBeenCalledTimes(10);
    expect(lockStaleClaims).toHaveBeenCalledWith({ thresholdMs: 10 * MINUTE_MS, limit: 1_000 });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("[retried=10000] [dropped=0]"));
  });

  test("should wake only streams whose rows are due", async () => {
    // Setup
    const { service, streamDeliveryStore, addStream, enqueue, rows, queue } = setup();
    const overdue = await addStream();
    const waiting = await addStream({ provider: LogProvider.Splunk });
    await enqueue(overdue, logs(1));
    await enqueue(waiting, logs(1));
    streamDeliveryStore.patch(rows(overdue)[0].id, {
      status: StreamDeliveryStatus.Retry,
      nextRetryAt: new Date(Date.now() - MINUTE_MS)
    });
    streamDeliveryStore.patch(rows(waiting)[0].id, {
      status: StreamDeliveryStatus.Retry,
      nextRetryAt: new Date(Date.now() + MINUTE_MS)
    });

    // Action
    await service.sweepStaleClaims();

    // Assert
    expect(queue.jobs.map((job) => job.data)).toEqual([
      { streamId: overdue.id, orgId: "org-a", provider: LogProvider.Datadog }
    ]);
  });
});

describe("StreamDeliveryService.runCleanup", () => {
  test("should prune delivered rows past their retention and keep the rest", async () => {
    // Setup
    const { service, streamDeliveryStore, addStream, enqueue, rows } = setup();
    const stream = await addStream();
    await enqueue(stream, logs(3));
    const [old, recent, pending] = rows(stream);
    streamDeliveryStore.patch(old.id, {
      status: StreamDeliveryStatus.Delivered,
      updatedAt: new Date(Date.now() - 16 * MINUTE_MS)
    });
    streamDeliveryStore.patch(recent.id, {
      status: StreamDeliveryStatus.Delivered,
      updatedAt: new Date(Date.now() - 14 * MINUTE_MS)
    });
    streamDeliveryStore.patch(pending.id, { updatedAt: new Date(Date.now() - 16 * MINUTE_MS) });

    // Action
    await service.runCleanup();

    // Assert
    expect(rows(stream).map((row) => row.id)).toEqual([recent.id, pending.id]);
  });

  test("should prune the rows of deleted streams", async () => {
    // Setup
    const { service, auditLogStreamStore, addStream, enqueue, rows } = setup();
    const deleted = await addStream();
    const live = await addStream();
    await enqueue(deleted, logs(2));
    await enqueue(live, logs(1));
    await auditLogStreamStore.deleteById(deleted.id);

    // Action
    await service.runCleanup();

    // Assert
    expect(rows(deleted)).toEqual([]);
    expect(rows(live)).toHaveLength(1);
  });

  test("should warn when the delivered rows outgrow the batches of one run", async () => {
    // Setup
    const { service, streamDeliveryStore } = setup();
    const deleteDelivered = vi.spyOn(streamDeliveryStore, "deleteDeliveredOlderThan").mockResolvedValue(10_000);

    // Action
    await service.runCleanup();

    // Assert
    expect(deleteDelivered).toHaveBeenCalledTimes(100);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("deleteDeliveredOlderThan hit the batch ceiling [maxBatches=100] [batchSize=10000]")
    );
  });

  test("should not fail the cron when a prune fails", async () => {
    // Setup
    const { service, streamDeliveryStore } = setup();
    vi.spyOn(streamDeliveryStore, "deleteDeliveredOlderThan").mockRejectedValue(new Error("statement timeout"));

    // Action
    const run = service.runCleanup();

    // Assert
    await expect(run).resolves.toBeUndefined();
  });
});
