import { describe, expect, test, vi } from "vitest";

import type { TDomainCron, TDomainQueue } from "@app/domains/lib/jobs";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { AuditLogCoreModule, EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { QueueName } from "@app/queue";

import { AuditLogStream, LogProvider } from "./models/audit-log-stream";
import { AuditLogStorageEeModule, type TAuditLogStorageEeConfig } from "./module";
import { buildAuditLogStorage } from "./testing/build-audit-log-storage";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const SCHEDULER_ID = "jsv1:audit-log-clickhouse-batch";
const STREAM_KEY = "audit-log-stream";

const setup = ({
  config = {},
  clickhouse = null
}: { config?: Partial<TAuditLogStorageEeConfig>; clickhouse?: { storesAuditLogs: boolean } | null } = {}) => {
  const queue = new FakeQueue();
  const keyStore = new InMemoryKeyStore();
  const crons: Parameters<TDomainCron["register"]>[0][] = [];
  const cronJob = { register: (job) => crons.push(job) } as TDomainCron;
  // Nothing in these tests may reach the main database: a stream lookup fails here.
  const replicaNode = vi.fn(() => {
    throw new Error("main database unavailable");
  });
  const module = new AuditLogStorageEeModule({
    db: { replicaNode } as never,
    auditLogDb: {} as never,
    clickhouse: clickhouse && { driver: {} as never, tableName: "audit_logs", insertSettings: {}, ...clickhouse },
    auditLogDrainBuffer: new AuditLogCoreModule({ keyStore, useTimeOrderedIds: false, isGenerationDisabled: false })
      .auditLogDrainBuffer,
    keyStore,
    queueService: queue as unknown as TDomainQueue,
    cronJob,
    mailer: {} as never,
    instanceConfigService: new FakeInstanceConfigService({ env: { DISABLE_POSTGRES_AUDIT_LOG_STORAGE: true } }),
    kmsDataKeyService: {} as never,
    licenseService: {} as never,
    orgPermissionService: {} as never,
    projectPermissionService: {} as never,
    projectsService: {} as never,
    organizationsService: {} as never,
    serverAdminService: {} as never,
    inAppNotificationService: {} as never,
    eventEmitterService: {} as never,
    productAuditLogScopes: {},
    certificateFilterResolver: {} as never,
    auditStreamActivityPolicy: {} as never,
    aiService: {} as never,
    userService: {} as never,
    orgIdentitySearch: {} as never,
    projectIdentitySearch: {} as never,
    projectEnvironments: {} as never,
    config: {
      isAuditLogStreamsEnabled: true,
      allowInternalIpStreams: false,
      siteUrl: "https://infisical.example.com",
      nodeEnv: "test",
      isCloud: false,
      isAuditLogGenerationDisabled: false,
      isSecondaryInstance: false,
      isGeneralWorkerRunModeEnabled: true,
      isDailyResourceCleanUpDevelopmentMode: false,
      ...config
    }
  });
  const bufferEntry = () =>
    keyStore.streamAdd(STREAM_KEY, "*", {
      data: JSON.stringify({
        id: "log-1",
        orgId: "org-1",
        createdAt: "2026-05-27T00:00:00.000Z",
        expiresAt: "2026-06-26T00:00:00.000Z",
        event: { type: "test-event", metadata: {} },
        actor: { type: "platform", metadata: {} }
      })
    });
  const buffered = async () => (await keyStore.streamCollect(STREAM_KEY, 10, 10)).entries.length;
  const cron = (name: string) => crons.find((job) => job.name === name);
  return { module, queue, crons, cron, replicaNode, bufferEntry, buffered };
};

describe("AuditLogStorageEeModule.start", () => {
  test("should arm the scheduler every 5000 ms and start the worker in the general worker run mode", async () => {
    // Setup
    const { module, queue } = setup({ config: { isGeneralWorkerRunModeEnabled: true } });

    // Action
    await module.start();

    // Assert
    expect(queue.schedulers.get(SCHEDULER_ID)).toEqual({ queue: QueueName.AuditLogClickHouseBatch, every: 5000 });
    expect(queue.handlers.has(QueueName.AuditLogClickHouseBatch)).toBe(true);
  });

  test("should start the worker but not arm the scheduler outside the general worker run mode", async () => {
    // Setup
    const { module, queue } = setup({ config: { isGeneralWorkerRunModeEnabled: false } });

    // Action
    await module.start();

    // Assert
    expect(queue.schedulers.size).toBe(0);
    expect(queue.handlers.has(QueueName.AuditLogClickHouseBatch)).toBe(true);
  });

  test("should start the stream flush worker and register the stream crons on every instance", async () => {
    // Setup
    const { module, queue, crons } = setup({ config: { isSecondaryInstance: true } });

    // Action
    await module.start();

    // Assert
    expect(queue.handlers.has(QueueName.AuditLogStreamOutbox)).toBe(true);
    const streamCrons = crons.filter((job) => job.name.startsWith("audit-log-stream-outbox"));
    expect(streamCrons).toEqual([
      expect.objectContaining({
        name: "audit-log-stream-outbox-stale-claim-sweeper",
        pattern: "*/5 * * * *",
        runHashTtlS: 60 * 60
      }),
      expect.objectContaining({
        name: "audit-log-stream-outbox-cleanup",
        pattern: "*/15 * * * *",
        runHashTtlS: 60 * 60
      })
    ]);
    streamCrons.forEach((job) => expect(job).not.toHaveProperty("enabled"));
  });

  test("should register the daily audit log cleanup at 03:30 with a 45 minute lease", async () => {
    // Setup
    const { module, cron } = setup();

    // Action
    await module.start();

    // Assert
    expect(cron("daily-audit-log-cleanup")).toMatchObject({
      pattern: "30 3 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handlerTimeoutMs: 45 * 60_000,
      leaseDurationMs: 45 * 60_000,
      enabled: true
    });
  });

  test("should run the daily audit log cleanup every five minutes in its development mode", async () => {
    // Setup
    const { module, cron } = setup({ config: { isDailyResourceCleanUpDevelopmentMode: true } });

    // Action
    await module.start();

    // Assert
    expect(cron("daily-audit-log-cleanup")).toMatchObject({
      pattern: "*/5 * * * *",
      handlerTimeoutMs: 5 * 60_000,
      leaseDurationMs: 5 * 60_000
    });
  });

  test.each([
    { isSecondaryInstance: true, clickhouse: null },
    { isSecondaryInstance: false, clickhouse: { storesAuditLogs: true } }
  ])(
    "should disable the daily audit log cleanup on a secondary instance or with ClickHouse storage (%o)",
    async ({ isSecondaryInstance, clickhouse }) => {
      // Setup
      const { module, cron } = setup({ config: { isSecondaryInstance }, clickhouse });

      // Action
      await module.start();

      // Assert
      expect(cron("daily-audit-log-cleanup")?.enabled).toBe(false);
    }
  );

  test("should keep org-wide counts and the daily cleanup when ClickHouse does not store audit logs", async () => {
    // Setup
    const { module, cron } = setup({ clickhouse: { storesAuditLogs: false } });

    // Action
    await module.start();

    // Assert
    expect(module.auditLogAnalyticsService.supportsOrgWideCounts()).toBe(true);
    expect(cron("daily-audit-log-cleanup")?.enabled).toBe(true);
  });

  test("should refuse a second start", async () => {
    // Setup
    const { module } = setup();
    await module.start();

    // Action
    const result = module.start();

    // Assert
    await expect(result).rejects.toThrow("Audit Log Storage was already started");
  });
});

describe("AuditLogStorageEeModule log streams gate", () => {
  test("should hand stored batches to log streams when AUDIT_LOG_STREAMS_ENABLED is on", async () => {
    // Setup
    const { module, queue, replicaNode, bufferEntry, buffered } = setup({ config: { isAuditLogStreamsEnabled: true } });
    await bufferEntry();
    await module.start();

    // Action
    await queue.tick(QueueName.AuditLogClickHouseBatch);

    // Assert
    expect(replicaNode).toHaveBeenCalled();
    expect(await buffered()).toBe(1);
  });

  test("should not hand stored batches to log streams when AUDIT_LOG_STREAMS_ENABLED is off", async () => {
    // Setup
    const { module, queue, replicaNode, bufferEntry, buffered } = setup({
      config: { isAuditLogStreamsEnabled: false }
    });
    await bufferEntry();
    await module.start();

    // Action
    await queue.tick(QueueName.AuditLogClickHouseBatch);

    // Assert
    expect(replicaNode).not.toHaveBeenCalled();
    expect(await buffered()).toBe(0);
  });
});

describe("audit logs to log streams, as buildAuditLogStorage() wires them", () => {
  test("should deliver a recorded audit log to the stream of its org", async () => {
    // Setup
    const { auditLogStreamStore, auditLogRecorderService, auditLogIngestionService, providerClients, queue } =
      buildAuditLogStorage();
    const credentials = { url: "https://logs.example.com" };
    await auditLogStreamStore.insert(
      AuditLogStream.create({
        orgId: "org-1",
        provider: LogProvider.Datadog,
        encryptedCredentials: Buffer.from(JSON.stringify(credentials)),
        filters: null
      })
    );
    await auditLogRecorderService.recordResolved({
      orgId: "org-1",
      policy: { retentionDays: 30 },
      event: { type: EventType.CREATE_SECRET, metadata: { secretKey: "KEY" } } as never,
      actor: { type: ActorType.PLATFORM, metadata: {} }
    });

    // Action
    await auditLogIngestionService.drain();
    await queue.drain();

    // Assert
    expect(providerClients[LogProvider.Datadog].batches).toEqual([
      { credentials, events: [expect.objectContaining({ orgId: "org-1", eventType: EventType.CREATE_SECRET })] }
    ]);
  });
});
