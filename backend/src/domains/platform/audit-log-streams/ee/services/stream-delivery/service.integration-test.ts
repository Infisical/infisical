import { randomUUID } from "node:crypto";

import { TableName, TAuditLogStreamOutbox, TEventOutbox } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainQueue } from "@app/domains/lib/jobs";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { EventResultStatus, EventsModule, TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { FakeAuditStreamActivityPolicy } from "../../../ce/testing/fake-audit-stream-activity-policy";
import { AuditLogStreamStore } from "../../data-access/audit-log-stream-store";
import { StreamDeliveryStore } from "../../data-access/stream-delivery-store";
import { StreamFlushDebounceCache } from "../../data-access/stream-flush-debounce-cache";
import { AuditLogStream, LogProvider } from "../../models/audit-log-stream";
import { StreamDeliveryStatus } from "../../models/stream-delivery";
import { MAX_ATTEMPTS } from "../../models/stream-delivery-limits";
import { FakeLogStreamProviderClient } from "../../testing/fake-log-stream-provider-client";
import { FakeStreamCredentialCipher } from "../../testing/fake-stream-credential-cipher";
import { FakeStreamDeliveryMetrics } from "../../testing/fake-stream-delivery-metrics";
import type { TAuditLogStreamsStores } from "../dependencies";
import {
  AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
  AuditLogStreamDeliveryFailedPayloadSchema
} from "../helpers/stream-delivery-events";
import { StreamFlushQueue } from "../helpers/stream-flush-queue";
import { StreamDeliveryService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const LAST_ATTEMPT = MAX_ATTEMPTS - 1;
const STALE_LOCKED_AT_MS = 11 * 60_000;

// The unit tests run on in-memory stores, so they can't show that the drop, the failing flag and the alert event
// commit as the service means them to on Postgres: the drop first, then the flag and the event together in a
// transaction of their own, emitted once however many workers race for the same edge.
describe("StreamDeliveryService on Postgres", () => {
  // The stale sweep and the overdue scan touch every stream's rows, so this file gets its own database.
  const h = setupIntegration({ freshDatabase: true });

  const build = ({ failEmitAfterWrite = false }: { failEmitAfterWrite?: boolean } = {}) => {
    const consumer = `it-audit-log-stream-${randomUUID().slice(0, 8)}`;
    // Never started, so only emit runs, on the real table.
    const events = new EventsModule({
      db: h.db,
      queueService: {} as never,
      cronJob: {} as never,
      isSecondaryInstance: false,
      isGeneralWorkerRunModeEnabled: false,
      isTelemetryEnabled: false
    });
    events.registerConsumer({
      name: consumer,
      dataSchema: AuditLogStreamDeliveryFailedPayloadSchema,
      subscribesTo: (type) => type === AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
      handle: async (received) => received.map((event) => ({ id: event.id, status: EventResultStatus.Delivered }))
    });
    // Writes the event, then fails, so the transaction that flags the stream has to roll both back.
    const eventEmitterService: TEventEmitterService = failEmitAfterWrite
      ? {
          emit: (toEmit) => events.eventEmitterService.emit(toEmit),
          within: (tx) => ({
            emit: async (toEmit) => {
              await events.eventEmitterService.within(tx).emit(toEmit);
              throw new Error("emit failed after writing");
            }
          })
        }
      : events.eventEmitterService;

    const connection = poolStoreConnection(h.db, () => h.db);
    const auditLogStreamStore = new AuditLogStreamStore(connection);
    const transactionRunner = new TransactionRunner<TAuditLogStreamsStores>(h.db, (trx, locks) => {
      const trxConnection = singleStoreConnection(trx);
      return {
        auditLogStreamStore: new AuditLogStreamStore(trxConnection),
        streamDeliveryStore: new StreamDeliveryStore(trxConnection),
        locks
      };
    });
    const clients = Object.fromEntries(
      Object.values(LogProvider).map((provider) => [provider, new FakeLogStreamProviderClient(provider)])
    ) as Record<LogProvider, FakeLogStreamProviderClient>;
    const client = clients[LogProvider.Custom];
    const cipher = new FakeStreamCredentialCipher();
    const service = new StreamDeliveryService(
      auditLogStreamStore,
      new StreamDeliveryStore(connection),
      transactionRunner,
      clients,
      cipher,
      new FakeAuditStreamActivityPolicy(),
      eventEmitterService,
      new StreamFlushQueue(
        new StreamFlushDebounceCache(new InMemoryKeyStore()),
        new FakeQueue() as unknown as TDomainQueue
      ),
      new FakeStreamDeliveryMetrics()
    );

    const addStream = async () => {
      const org = await h.factories.organization();
      return auditLogStreamStore.insert(
        AuditLogStream.create({
          orgId: org.id,
          provider: LogProvider.Custom,
          encryptedCredentials: await cipher.encrypt(org.id, { url: "https://logs.example.com", headers: [] }),
          filters: null
        })
      );
    };
    const enqueue = async (
      stream: AuditLogStream,
      { attempts = 0, status, lockedAt }: { attempts?: number; status?: StreamDeliveryStatus; lockedAt?: Date } = {}
    ) => {
      const auditLogId = randomUUID();
      await new StreamDeliveryStore(connection).insertMany([
        {
          streamId: stream.id,
          orgId: stream.orgId,
          payload: { id: auditLogId, createdAt: new Date().toISOString(), eventType: "create-secret" }
        }
      ]);
      await h
        .db(TableName.AuditLogStreamOutbox)
        .where({ streamId: stream.id, auditLogId })
        .update({ attempts, ...(status ? { status } : {}), ...(lockedAt ? { lockedAt } : {}) });
    };
    const rows = (stream: AuditLogStream) =>
      h.db(TableName.AuditLogStreamOutbox).where({ streamId: stream.id }).select<TAuditLogStreamOutbox[]>("*");
    const health = async (stream: AuditLogStream) => {
      const found = await auditLogStreamStore.findById(stream.id);
      return { failingSince: found?.failingSince ?? null, lastDeliveryError: found?.lastDeliveryError ?? null };
    };
    const emitted = async () => {
      const found = await h
        .db(TableName.EventOutbox)
        .where({ consumer, eventType: AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT })
        .orderBy("id", "asc")
        .select<TEventOutbox[]>("*");
      // The alert provider reads the payload through this schema, so every emitted payload must pass it.
      found.forEach((row) => AuditLogStreamDeliveryFailedPayloadSchema.parse(row.payload));
      return found;
    };
    const drain = (stream: AuditLogStream) =>
      service.runFlushJob({ streamId: stream.id, orgId: stream.orgId, provider: stream.provider });

    return { service, auditLogStreamStore, client, cipher, addStream, enqueue, rows, health, emitted, drain };
  };

  test("markFailing flips a healthy stream exactly once under concurrent workers", async () => {
    const { auditLogStreamStore, addStream, health } = build();
    const stream = await addStream();

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        auditLogStreamStore.markFailing({ streamId: stream.id, errorMessage: `w${i}` })
      )
    );

    expect(results.filter((failingSince) => failingSince !== null)).toHaveLength(1);
    const after = await health(stream);
    expect(after.failingSince).toBeInstanceOf(Date);
    expect(after.lastDeliveryError).toMatch(/^w[0-4]$/);
  });

  test("delivers a healthy stream's rows and leaves its health and the event table alone", async () => {
    const { client, addStream, enqueue, rows, health, emitted, drain } = build();
    const stream = await addStream();
    await enqueue(stream);

    await drain(stream);

    expect((await rows(stream)).map((row) => row.status)).toEqual([StreamDeliveryStatus.Delivered]);
    expect(client.batches).toHaveLength(1);
    expect(await health(stream)).toEqual({ failingSince: null, lastDeliveryError: null });
    expect(await emitted()).toHaveLength(0);
  });

  test("a failure that can still retry does not flag the stream or emit", async () => {
    const { client, addStream, enqueue, rows, health, emitted, drain } = build();
    const stream = await addStream();
    await enqueue(stream);
    client.failWith = new Error("Request failed with status code 500");

    await drain(stream);

    expect((await rows(stream)).map(({ status, attempts }) => ({ status, attempts }))).toEqual([
      { status: StreamDeliveryStatus.Retry, attempts: 1 }
    ]);
    expect(await health(stream)).toEqual({ failingSince: null, lastDeliveryError: null });
    expect(await emitted()).toHaveLength(0);
  });

  test("exhausting rows drops them, flags the stream and emits one event", async () => {
    const { client, addStream, enqueue, rows, health, emitted, drain } = build();
    const stream = await addStream();
    await enqueue(stream, { attempts: LAST_ATTEMPT });
    await enqueue(stream, { attempts: LAST_ATTEMPT });
    client.failWith = new Error("Request failed with status code 500");

    await drain(stream);

    expect(await rows(stream)).toHaveLength(0);
    const after = await health(stream);
    expect(after.failingSince).toBeInstanceOf(Date);
    expect(after.lastDeliveryError).toContain("500");
    const events = await emitted();
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      orgId: stream.orgId,
      resourceType: "audit-log.stream",
      resourceId: null,
      targetIds: [stream.id],
      provider: LogProvider.Custom,
      droppedCount: 2
    });
  });

  test("a failed emit keeps the drop and rolls back the failing flag with the event", async () => {
    const { client, addStream, enqueue, rows, health, emitted, drain } = build({ failEmitAfterWrite: true });
    const stream = await addStream();
    await enqueue(stream, { attempts: LAST_ATTEMPT });
    client.failWith = new Error("Request failed with status code 500");

    await drain(stream);

    expect(await rows(stream)).toHaveLength(0);
    expect(await health(stream)).toEqual({ failingSince: null, lastDeliveryError: null });
    expect(await emitted()).toHaveLength(0);
  });

  test("a stream that stays down does not emit again, and keeps its first failure time", async () => {
    const { client, addStream, enqueue, health, emitted, drain } = build();
    const stream = await addStream();
    client.failWith = new Error("Request failed with status code 500");
    await enqueue(stream, { attempts: LAST_ATTEMPT });
    await drain(stream);
    const first = await health(stream);

    await enqueue(stream, { attempts: LAST_ATTEMPT });
    await drain(stream);

    expect(await emitted()).toHaveLength(1);
    expect((await health(stream)).failingSince).toEqual(first.failingSince);
  });

  test("a delivery after the outage clears the failing state without emitting, and a new outage emits again", async () => {
    const { client, addStream, enqueue, health, emitted, drain } = build();
    const stream = await addStream();
    client.failWith = new Error("Request failed with status code 500");
    await enqueue(stream, { attempts: LAST_ATTEMPT });
    await drain(stream);

    client.failWith = null;
    await enqueue(stream);
    await drain(stream);
    expect(await health(stream)).toEqual({ failingSince: null, lastDeliveryError: null });
    expect(await emitted()).toHaveLength(1);

    client.failWith = new Error("Request failed with status code 500");
    await enqueue(stream, { attempts: LAST_ATTEMPT });
    await drain(stream);
    expect(await emitted()).toHaveLength(2);
  });

  test("credentials that can't be decrypted end in a failing stream instead of stuck rows", async () => {
    const { client, cipher, addStream, enqueue, rows, health, emitted, drain } = build();
    const stream = await addStream();
    await enqueue(stream, { attempts: LAST_ATTEMPT });
    cipher.failWith = new Error("kms unreachable");

    await drain(stream);

    expect(client.batches).toHaveLength(0);
    expect(await rows(stream)).toHaveLength(0);
    expect((await health(stream)).lastDeliveryError).toContain("Could not decrypt this stream's credentials");
    expect(await emitted()).toHaveLength(1);
  });

  test("dropping exhausted stale claims flags the stream and emits one event", async () => {
    const { service, addStream, enqueue, rows, health, emitted } = build();
    const stream = await addStream();
    const lockedAt = new Date(Date.now() - STALE_LOCKED_AT_MS);
    await enqueue(stream, { attempts: LAST_ATTEMPT, status: StreamDeliveryStatus.Processing, lockedAt });
    await enqueue(stream, { attempts: LAST_ATTEMPT, status: StreamDeliveryStatus.Processing, lockedAt });

    await service.sweepStaleClaims();

    expect(await rows(stream)).toHaveLength(0);
    const after = await health(stream);
    expect(after.failingSince).toBeInstanceOf(Date);
    expect(after.lastDeliveryError).toContain("delivery worker stopped");
    const events = await emitted();
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ targetIds: [stream.id], droppedCount: 2 });
  });
});
