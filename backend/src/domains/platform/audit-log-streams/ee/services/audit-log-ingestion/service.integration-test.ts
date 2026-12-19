import { randomUUID } from "node:crypto";

import { TableName, type TAuditLogs } from "@app/db/schemas";
import { singleStoreConnection } from "@app/domains/lib/data-access";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { AuditLogModule, EventType } from "@app/domains/platform/audit-log/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { AuditLogStore } from "../../data-access/audit-log-store";
import { AuditLogStreamsEeModule } from "../../module";
import { FakeAuditLogIngestionMetrics } from "../../testing/fake-audit-log-ingestion-metrics";
import type { TAuditLogStores } from "../dependencies";
import { PostgresAuditLogStorageService } from "../postgres-audit-log-storage/service";
import { AuditLogIngestionService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

describe("AuditLogIngestionService.drain on Postgres", () => {
  const h = setupIntegration();

  const build = () => {
    const keyStore = new InMemoryKeyStore();
    const auditLog = new AuditLogModule({ keyStore, useTimeOrderedIds: false, isGenerationDisabled: false });
    const recorder = auditLog.auditLogRecorderService;
    const ingestion = new AuditLogStreamsEeModule({
      db: h.db,
      auditLogDb: h.db,
      auditLogDrainBuffer: auditLog.auditLogDrainBuffer,
      queueService: new FakeQueue() as never,
      instanceConfigService: new FakeInstanceConfigService(),
      clickhouse: null,
      isGeneralWorkerRunModeEnabled: false
    });
    const delivered: TAuditLogs[] = [];
    ingestion.registerConsumer({
      name: "it",
      deliver: async (rows) => {
        delivered.push(...rows);
      }
    });
    return { keyStore, recorder, ingestion, delivered };
  };

  test("should store recorded logs in audit_logs, hand them to the consumer and empty the buffer", async () => {
    // Setup
    const tn = await h.newTenant();
    const { keyStore, recorder, ingestion, delivered } = build();
    await recorder.recordResolved({
      orgId: tn.org.id,
      project: { id: tn.project.id, name: tn.project.name },
      policy: { retentionDays: 30, projectRetentionDays: 7 },
      event: { type: EventType.CREATE_SECRET, metadata: { secretKey: "KEY" } } as never,
      actor: { type: ActorType.PLATFORM, metadata: {} }
    });

    // Action
    await ingestion.auditLogIngestionService.drain();

    // Assert
    const stored = await h.db(TableName.AuditLog).where({ orgId: tn.org.id });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ projectId: tn.project.id, projectName: tn.project.name });
    const days = ((stored[0].expiresAt as Date).getTime() - (stored[0].createdAt as Date).getTime()) / 86_400_000;
    expect(days).toBe(7);
    expect(delivered.map((row) => row.id)).toEqual([stored[0].id]);
    expect((await keyStore.streamCollect("audit-log-stream", 10, 10)).entries).toHaveLength(0);
  });

  test("should store a log whose user agent and IP address are longer than their columns, cut to fit", async () => {
    // Setup
    const tn = await h.newTenant();
    const { keyStore, recorder, ingestion, delivered } = build();
    const record = (request: { userAgent?: string; ipAddress?: string } = {}) =>
      recorder.recordResolved({
        orgId: tn.org.id,
        policy: { retentionDays: 30 },
        event: { type: EventType.CREATE_SECRET, metadata: { secretKey: "KEY" } } as never,
        actor: { type: ActorType.PLATFORM, metadata: {} },
        ...request
      });
    await record();
    await record({ userAgent: "A".repeat(300), ipAddress: "1".repeat(300) });
    await record();

    // Action
    await ingestion.auditLogIngestionService.drain();

    // Assert
    const stored = await h.db(TableName.AuditLog).where({ orgId: tn.org.id });
    expect(stored).toHaveLength(3);
    expect(stored).toContainEqual(expect.objectContaining({ userAgent: "A".repeat(255), ipAddress: "1".repeat(255) }));
    expect(delivered).toHaveLength(3);
    expect((await keyStore.streamCollect("audit-log-stream", 10, 10)).entries).toHaveLength(0);
  });

  test("should store and deliver a log whose metadata nests too deep to serialize, cut to 100 levels", async () => {
    // Setup
    const tn = await h.newTenant();
    const { keyStore, ingestion, delivered } = build();
    const createdAt = new Date();
    // JSON text, the way a token's claims arrive: serializing a value nested this deep would overflow the stack in the
    // test itself. An integer-like key keeps V8 off its serializer that doesn't recurse.
    const append = async (metadataText: string) => {
      const entry = {
        id: randomUUID(),
        orgId: tn.org.id,
        createdAt: createdAt.toISOString(),
        expiresAt: new Date(createdAt.getTime() + 86_400_000).toISOString(),
        event: { type: EventType.LOGIN_IDENTITY_OIDC_AUTH, metadata: "<metadata>" },
        actor: { type: ActorType.PLATFORM, metadata: {} }
      };
      const data = JSON.stringify(entry).replace('"<metadata>"', () => metadataText);
      await keyStore.streamAdd("audit-log-stream", "*", { data });
    };
    await append(`{"position":"before"}`);
    await append(`{"0":1,"oidcClaimsReceived":${"[".repeat(20_000)}1${"]".repeat(20_000)}}`);
    await append(`{"position":"after"}`);

    // Action
    await ingestion.auditLogIngestionService.drain();

    // Assert
    const stored = await h.db(TableName.AuditLog).where({ orgId: tn.org.id });
    expect(stored).toHaveLength(3);
    const cut = stored.find((row) => "oidcClaimsReceived" in (row.eventMetadata as object));
    expect(cut?.eventMetadata).toEqual(
      JSON.parse(
        `{"0":1,"oidcClaimsReceived":${"[".repeat(99)}"Truncated: nested more than 100 levels deep"${"]".repeat(99)}}`
      )
    );
    expect(delivered).toHaveLength(3);
    expect((await keyStore.streamCollect("audit-log-stream", 10, 10)).entries).toHaveLength(0);
  });

  test("should leave the buffer untrimmed when Postgres fails the insert, and store the batch on the next drain", async () => {
    // Setup
    const tn = await h.newTenant();
    const keyStore = new InMemoryKeyStore();
    const auditLog = new AuditLogModule({ keyStore, useTimeOrderedIds: false, isGenerationDisabled: false });
    const recorder = auditLog.auditLogRecorderService;
    let transactions = 0;
    // The first transaction fails inside Postgres and rolls back, like a lost connection mid-batch.
    const transactionRunner = new TransactionRunner<TAuditLogStores>(h.db, (trx, locks) => {
      transactions += 1;
      const failing = transactions === 1;
      return {
        auditLogStore: failing
          ? {
              insertBatch: async () => {
                await trx.raw("select 1 / 0");
              }
            }
          : new AuditLogStore(singleStoreConnection(trx)),
        locks
      };
    });
    const ingestion = new AuditLogIngestionService(
      auditLog.auditLogDrainBuffer,
      new PostgresAuditLogStorageService(transactionRunner, new FakeInstanceConfigService()),
      () => [],
      new FakeAuditLogIngestionMetrics()
    );
    await recorder.recordResolved({
      orgId: tn.org.id,
      policy: { retentionDays: 30 },
      event: { type: EventType.CREATE_SECRET, metadata: { secretKey: "KEY" } } as never,
      actor: { type: ActorType.PLATFORM, metadata: {} }
    });
    await ingestion.drain();
    const afterFailure = (await keyStore.streamCollect("audit-log-stream", 10, 10)).entries.length;

    // Action
    await ingestion.drain();

    // Assert
    expect(afterFailure).toBe(1);
    expect(await h.db(TableName.AuditLog).where({ orgId: tn.org.id })).toHaveLength(1);
    expect((await keyStore.streamCollect("audit-log-stream", 10, 10)).entries).toHaveLength(0);
  });
});
