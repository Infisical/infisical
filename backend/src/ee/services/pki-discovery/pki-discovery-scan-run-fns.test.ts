import { randomUUID } from "node:crypto";
import { DatabaseSync, SQLInputValue } from "node:sqlite";

import knex, { Knex } from "knex";
// @ts-expect-error knex ships no types for its dialects
import UntypedSqliteClient from "knex/lib/dialects/better-sqlite3";

import { TDbClient } from "@app/db";
import { TableName, TPkiDiscoveryConfigs, TPkiDiscoveryConfigsInsert, TPkiDiscoveryScanHistory } from "@app/db/schemas";
import { QueueJobs, QueueName } from "@app/queue/queue-service";

import { pkiDiscoveryConfigDALFactory } from "./pki-discovery-config-dal";
import { pkiDiscoveryQueueFactory } from "./pki-discovery-queue";
import { pkiDiscoveryScanHistoryDALFactory } from "./pki-discovery-scan-history-dal";
import {
  discardScanRunIfDeleted,
  failScanRun,
  finishScanRun,
  MAX_SCANNED_TARGETS_IN_RESPONSE,
  PkiDiscoveryScannedTargetStatus,
  startScanRun,
  summarizeScannedTargets
} from "./pki-discovery-scan-run-fns";
import { pkiDiscoveryServiceFactory } from "./pki-discovery-service";
import { PkiDiscoveryScanStatus, PkiDiscoveryType, TTriggerPkiDiscoveryScanDTO } from "./pki-discovery-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const deps = () => {
  const historyUpdate = vi.fn();
  return {
    historyUpdate,
    deps: {
      pkiDiscoveryConfigDAL: {
        transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx")),
        updateById: vi.fn(),
        recordScanOutcome: vi.fn(),
        findById: vi.fn()
      },
      pkiDiscoveryScanHistoryDAL: { create: vi.fn(), updateById: historyUpdate, deleteById: vi.fn() }
    } as unknown as Parameters<typeof finishScanRun>[1]
  };
};

const run = {
  discoveryId: "discovery-1",
  scanHistoryId: "scan-1",
  status: PkiDiscoveryScanStatus.Completed,
  completedAt: new Date("2026-12-18T00:00:00Z"),
  targetsScannedCount: 2,
  certificatesFoundCount: 0,
  installationsFoundCount: 0,
  errorMessage: null
};

describe("startScanRun", () => {
  test("records when the scan started as the scan's age", async () => {
    const { deps: scanDeps } = deps();
    const startedAt = new Date("2026-12-18T00:00:00Z");

    await startScanRun("discovery-1", "scan-1", startedAt, scanDeps);

    expect(scanDeps.pkiDiscoveryConfigDAL.updateById).toHaveBeenCalledWith(
      "discovery-1",
      { lastScanStatus: PkiDiscoveryScanStatus.Running, lastScanJobId: "scan-1", lastScanQueuedAt: startedAt },
      "tx"
    );
  });
});

describe("finishScanRun", () => {
  test("stores the targets as one JSON document, since a bare array would be sent as a Postgres array", async () => {
    const { deps: scanDeps, historyUpdate } = deps();
    const scannedTargets = [
      {
        connectionName: "prod",
        accountId: "111122223333",
        region: "us-east-1",
        status: PkiDiscoveryScannedTargetStatus.Complete
      },
      {
        connectionName: "prod",
        accountId: "111122223333",
        region: "eu-west-1",
        status: PkiDiscoveryScannedTargetStatus.Failed
      }
    ];

    await finishScanRun({ ...run, scannedTargets }, scanDeps);

    const [, update] = historyUpdate.mock.calls[0] as [string, { scannedTargets: unknown }];
    expect(typeof update.scannedTargets).toBe("string");
    expect(JSON.parse(update.scannedTargets as string)).toEqual(scannedTargets);
  });

  test("writes the column the previous release reads only when the run completed", async () => {
    const completed = deps();
    const failed = deps();

    await finishScanRun(run, completed.deps);
    await finishScanRun({ ...run, status: PkiDiscoveryScanStatus.Failed }, failed.deps);

    expect(completed.deps.pkiDiscoveryConfigDAL.recordScanOutcome).toHaveBeenCalledWith(
      "discovery-1",
      { scanHistoryId: "scan-1" },
      expect.objectContaining({ lastScanStatus: PkiDiscoveryScanStatus.Completed, lastScannedAt: run.completedAt }),
      "tx"
    );
    const [, , failedUpdate] = vi.mocked(failed.deps.pkiDiscoveryConfigDAL.recordScanOutcome).mock.calls[0];
    expect(failedUpdate).toMatchObject({ lastScanStatus: PkiDiscoveryScanStatus.Failed });
    expect(failedUpdate).not.toHaveProperty("lastScannedAt");
  });

  test("stores null for scan types that list no targets", async () => {
    const { deps: scanDeps, historyUpdate } = deps();

    await finishScanRun(run, scanDeps);

    expect(historyUpdate).toHaveBeenCalledWith("scan-1", expect.objectContaining({ scannedTargets: null }), "tx");
  });
});

describe("summarizeScannedTargets", () => {
  const target = (region: string, status: PkiDiscoveryScannedTargetStatus) => ({
    connectionName: "aws-prod",
    accountId: "111122223333",
    region,
    status
  });

  test("returns failed and partial targets first, and caps the list", () => {
    const complete = Array.from({ length: MAX_SCANNED_TARGETS_IN_RESPONSE + 10 }, (_, index) =>
      target(`region-${index}`, PkiDiscoveryScannedTargetStatus.Complete)
    );
    const scannedTargets = [
      ...complete,
      target("eu-west-1", PkiDiscoveryScannedTargetStatus.Partial),
      target("ap-southeast-2", PkiDiscoveryScannedTargetStatus.Failed)
    ];

    const summary = summarizeScannedTargets({ id: "scan-1", scannedTargets });

    expect(summary).not.toHaveProperty("scannedTargetsCount");
    expect(summary.scannedTargets).toHaveLength(MAX_SCANNED_TARGETS_IN_RESPONSE);
    expect(summary.scannedTargets?.slice(0, 3).map(({ region }) => region)).toEqual([
      "ap-southeast-2",
      "eu-west-1",
      "region-0"
    ]);
  });

  test("returns null for a scan that recorded no targets", () => {
    expect(summarizeScannedTargets({ id: "scan-1", scannedTargets: null })).toMatchObject({
      scannedTargets: null
    });
  });
});

describe("discardScanRunIfDeleted", () => {
  const PRIMARY = "primary";
  const runDeps = (onPrimary: unknown, onReplica: unknown) => {
    const deleteById = vi.fn();
    return {
      deleteById,
      discardDeps: {
        pkiDiscoveryConfigDAL: {
          findById: vi.fn(async (_id: string, tx?: unknown) => (tx === PRIMARY ? onPrimary : onReplica)),
          primaryNode: vi.fn(() => PRIMARY)
        },
        pkiDiscoveryScanHistoryDAL: { deleteById }
      } as unknown as Parameters<typeof discardScanRunIfDeleted>[2]
    };
  };

  test("keeps the run of a job the replica hasn't received yet", async () => {
    const { discardDeps, deleteById } = runDeps({ id: "discovery-1" }, undefined);

    await expect(discardScanRunIfDeleted("discovery-1", "history-1", discardDeps)).resolves.toBe(false);
    expect(deleteById).not.toHaveBeenCalled();
  });

  test("discards the run of a job deleted while the replica still shows it", async () => {
    const { discardDeps, deleteById } = runDeps(undefined, { id: "discovery-1" });

    await expect(discardScanRunIfDeleted("discovery-1", "history-1", discardDeps)).resolves.toBe(true);
    expect(deleteById).toHaveBeenCalledWith("history-1");
  });
});

describe("the job's scan state belongs to the run named in lastScanJobId", () => {
  const { Pending, Running, Completed, Failed } = PkiDiscoveryScanStatus;
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
  const connections: Knex[] = [];

  const openSqlite = async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.function("pg_advisory_xact_lock", { varargs: true }, () => null);
    sqlite.function("clock_now", {}, () => Date.now());
    return {
      prepare: (sql: string) => {
        const statement = sqlite.prepare(sql);
        return {
          reader: statement.columns().length > 0,
          all: (bindings: SQLInputValue[]) => statement.all(...bindings),
          run: (bindings: SQLInputValue[]) => statement.run(...bindings)
        };
      },
      close: () => sqlite.close()
    };
  };

  // knex's SQLite dialect over Node's built-in SQLite, so the DAL's own SQL decides which rows it writes.
  class SqliteClient extends (UntypedSqliteClient as typeof Knex.Client) {}
  Object.assign(SqliteClient.prototype, { _driver: () => undefined, acquireRawConnection: openSqlite });

  const database = async () => {
    // Postgres returns timestamps as Dates and jsonb as objects; SQLite holds both as plain values.
    const toPostgresRow = (row: unknown) =>
      row && typeof row === "object"
        ? Object.fromEntries(
            Object.entries(row).map(([key, value]) => {
              if (key.endsWith("At") && typeof value === "number") return [key, new Date(value)];
              if (key === "targetConfig" && typeof value === "string") return [key, JSON.parse(value) as unknown];
              return [key, value as unknown];
            })
          )
        : row;
    const db = knex({
      client: SqliteClient,
      connection: { filename: ":memory:" },
      useNullAsDefault: true,
      postProcessResponse: (result: unknown) =>
        Array.isArray(result) ? result.map(toPostgresRow) : toPostgresRow(result)
    });
    connections.push(db);
    await db.raw(`CREATE TABLE ${TableName.PkiDiscoveryConfig} (
      "id" TEXT PRIMARY KEY, "projectId" TEXT, "name" TEXT, "discoveryType" TEXT, "targetConfig" TEXT,
      "isActive" INTEGER DEFAULT 1, "lastScanStatus" TEXT, "lastScanJobId" TEXT, "lastScanMessage" TEXT,
      "lastScannedAt" INTEGER, "lastScanQueuedAt" INTEGER, "updatedAt" INTEGER)`);
    await db.raw(`CREATE TABLE ${TableName.PkiDiscoveryScanHistory} (
      "id" TEXT PRIMARY KEY, "discoveryConfigId" TEXT, "startedAt" INTEGER,
      "completedAt" INTEGER, "status" TEXT, "errorMessage" TEXT, "scannedTargets" TEXT, "targetsScannedCount" INTEGER,
      "certificatesFoundCount" INTEGER, "installationsFoundCount" INTEGER, "installationsRemovedCount" INTEGER,
      "targetsFailedCount" INTEGER DEFAULT 0, "createdAt" INTEGER DEFAULT (unixepoch() * 1000))`);
    // Postgres's trigger, which moves updatedAt on every write, whichever release makes it.
    await db.raw(`CREATE TRIGGER touch AFTER UPDATE ON ${TableName.PkiDiscoveryConfig} BEGIN
      UPDATE ${TableName.PkiDiscoveryConfig} SET "updatedAt" = clock_now() WHERE id = NEW.id; END`);
    await db.raw(`CREATE TABLE ${TableName.PkiDiscoveryInstallation} ("id" TEXT, "discoveryId" TEXT)`);
    const client = Object.assign(db, { primaryNode: () => db, replicaNode: () => db }) as unknown as TDbClient;
    const dal = pkiDiscoveryConfigDALFactory(client);
    const scanDeps = {
      pkiDiscoveryConfigDAL: dal,
      pkiDiscoveryScanHistoryDAL: pkiDiscoveryScanHistoryDALFactory(client)
    };
    const seed = (id: string, state: Partial<TPkiDiscoveryConfigs> = {}) =>
      db
        .table(TableName.PkiDiscoveryConfig)
        .insert({ id, projectId: "project-1", updatedAt: new Date(), ...state } as TPkiDiscoveryConfigsInsert);
    const job = () => db.table<TPkiDiscoveryConfigs>(TableName.PkiDiscoveryConfig).where({ id: "job-1" }).first();
    const history = (id: string) =>
      db.table<TPkiDiscoveryScanHistory>(TableName.PkiDiscoveryScanHistory).where({ id }).first();
    const start = async (startedAt: Date) => {
      const scanHistoryId = randomUUID();
      await startScanRun("job-1", scanHistoryId, startedAt, scanDeps);
      return scanHistoryId;
    };
    return { db, dal, scanDeps, seed, start, job, history };
  };
  type TDatabase = Awaited<ReturnType<typeof database>>;

  afterEach(async () => {
    await Promise.all(connections.splice(0).map((db) => db.destroy()));
  });

  // What the previous release writes when it starts a scan: it doesn't know lastScanQueuedAt.
  const startOnPreviousRelease = async ({ db }: TDatabase, runId: string) => {
    await db
      .table(TableName.PkiDiscoveryConfig)
      .where({ id: "job-1" })
      .update({ lastScanStatus: Running, lastScanJobId: runId });
  };

  describe.each([
    {
      ends: "finishes",
      status: Completed,
      end: (scanHistoryId: string, { scanDeps }: TDatabase) =>
        finishScanRun(
          { ...run, discoveryId: "job-1", scanHistoryId, errorMessage: "One region was skipped." },
          scanDeps
        ),
      written: {
        lastScanStatus: Completed,
        lastScanMessage: "One region was skipped.",
        lastScannedAt: run.completedAt
      }
    },
    {
      ends: "fails",
      status: Failed,
      end: (scanHistoryId: string, { scanDeps }: TDatabase) =>
        failScanRun("job-1", { scanHistoryId, claimedAt: undefined }, "Access denied.", scanDeps),
      written: { lastScanStatus: Failed, lastScanMessage: "Access denied.", lastScannedAt: null }
    }
  ])("a run that $ends", ({ status, end, written }) => {
    test("writes its result to the job while the job names it", async () => {
      const world = await database();
      await world.seed("job-1");
      const own = await world.start(hoursAgo(1));

      await end(own, world);

      expect(await world.job()).toMatchObject({ lastScanJobId: own, ...written });
      expect(await world.history(own)).toMatchObject({ status });
    });

    test("leaves the newer run's state alone, so other scans in the project still wait for it", async () => {
      const world = await database();
      await world.seed("job-1");
      await world.seed("job-2");
      const older = await world.start(hoursAgo(21));
      const newer = await world.start(hoursAgo(1));
      const before = await world.job();

      await end(older, world);

      expect(await world.job()).toEqual({ ...before, updatedAt: expect.any(Date) as Date });
      expect(before).toMatchObject({ lastScanStatus: Running, lastScanJobId: newer });
      expect(await world.dal.claimScanSlot("job-2", "project-1")).toBeNull();
      expect(await world.history(older)).toMatchObject({ status });
      expect(await world.history(newer)).toMatchObject({ status: Running });
    });

    test("leaves a job claimed again as Pending alone before its new run starts", async () => {
      const world = await database();
      await world.seed("job-1");
      const older = await world.start(hoursAgo(21));
      expect(await world.dal.claimScanSlot("job-1", "project-1")).toBeInstanceOf(Date);
      const before = await world.job();

      await end(older, world);

      expect(await world.job()).toEqual({ ...before, updatedAt: expect.any(Date) as Date });
      expect(await world.history(older)).toMatchObject({ status });
    });

    test("writes its result after a claim over it was released", async () => {
      const world = await database();
      await world.seed("job-1");
      const own = await world.start(hoursAgo(21));
      const beforeClaim = await world.job();
      const claimedAt = await world.dal.claimScanSlot("job-1", "project-1");
      await world.dal.releaseScanClaim("job-1", claimedAt as Date, beforeClaim as TPkiDiscoveryConfigs);

      await end(own, world);

      expect(await world.job()).toMatchObject({ lastScanJobId: own, ...written });
    });

    test("ends quietly when the job was deleted during the scan", async () => {
      const world = await database();
      await world.seed("job-1");
      const own = await world.start(hoursAgo(1));
      await world.db.table(TableName.PkiDiscoveryScanHistory).delete();
      await world.db.table(TableName.PkiDiscoveryConfig).delete();

      await expect(end(own, world)).resolves.toBeUndefined();

      expect(await world.job()).toBeUndefined();
      expect(await world.history(own)).toBeUndefined();
    });

    test("leaves alone a newer run the previous release started", async () => {
      const world = await database();
      await world.seed("job-1");
      const older = await world.start(hoursAgo(21));
      await startOnPreviousRelease(world, "previous-release-run");
      const before = await world.job();

      await end(older, world);

      expect(await world.job()).toEqual({ ...before, updatedAt: expect.any(Date) as Date });
    });

    test("writes its result over one the previous release wrote for an older run", async () => {
      const world = await database();
      await world.seed("job-1");
      const own = await world.start(hoursAgo(1));
      await world.dal.updateById("job-1", { lastScanStatus: Failed, lastScanMessage: "An older run's failure." });

      await end(own, world);

      expect(await world.job()).toMatchObject({ lastScanJobId: own, ...written });
    });
  });

  describe("a run that died before it started", () => {
    const die = ({ scanDeps }: TDatabase, claimedAt: Date | null = null) =>
      failScanRun("job-1", { scanHistoryId: randomUUID(), claimedAt }, "KMS is unavailable.", scanDeps);

    test("fails the job its own claim left Pending", async () => {
      const world = await database();
      await world.seed("job-1");
      const claimedAt = await world.dal.claimScanSlot("job-1", "project-1");

      await die(world, claimedAt);

      expect(await world.job()).toMatchObject({ lastScanStatus: Failed, lastScanMessage: "KMS is unavailable." });
    });

    test.each([
      ["never scanned", {}],
      ["last completed", { lastScanStatus: Completed, lastScanJobId: "scan-1", lastScanQueuedAt: hoursAgo(1) }],
      [
        "left Running by a lost scan",
        { lastScanStatus: Running, lastScanJobId: "scan-1", lastScanQueuedAt: hoursAgo(21) }
      ],
      ["left Pending by a lost claim", { lastScanStatus: Pending, lastScanQueuedAt: hoursAgo(21) }],
      ["left Running by a scan the previous release lost", { lastScanStatus: Running, updatedAt: hoursAgo(21) }]
    ])("fails a scheduled job that was %s, which has no claim", async (_case, state) => {
      const world = await database();
      await world.seed("job-1", state);

      await die(world);

      expect(await world.job()).toMatchObject({ lastScanStatus: Failed, lastScanMessage: "KMS is unavailable." });
    });

    test.each([
      ["this release", { lastScanQueuedAt: hoursAgo(1) }],
      ["the previous release", { updatedAt: hoursAgo(1) }]
    ])("leaves a scan %s is running alone", async (_case, age) => {
      const world = await database();
      await world.seed("job-1", { lastScanStatus: Running, lastScanJobId: "scan-2", ...age });
      const before = await world.job();

      await die(world);

      expect(await world.job()).toEqual({ ...before, updatedAt: expect.any(Date) as Date });
    });

    test("ends quietly when the job is gone", async () => {
      const world = await database();

      await expect(die(world)).resolves.toBeUndefined();
    });
  });

  describe("releasing a claim", () => {
    const claimed = async () => {
      const world = await database();
      await world.seed("job-1");
      const beforeClaim = (await world.job()) as TPkiDiscoveryConfigs;
      const claimedAt = await world.dal.claimScanSlot("job-1", "project-1");
      return { ...world, release: () => world.dal.releaseScanClaim("job-1", claimedAt as Date, beforeClaim) };
    };

    test("leaves a run that started since alone", async () => {
      const { start, job, release } = await claimed();
      await start(hoursAgo(0));
      const before = await job();

      await release();

      expect(await job()).toEqual({ ...before, updatedAt: expect.any(Date) as Date });
    });
  });

  type TQueuedJob = { name: QueueJobs; data?: unknown };
  // The calls of one method that fail, after the first `skip`. replyLost commits the write first, then fails.
  type TFault = { times: number; skip?: number; replyLost?: boolean };
  type TFaults = Partial<Record<string, TFault>>;
  const CONNECTION_LOST = "Connection terminated unexpectedly";

  const withFaults = <T extends object>(target: T, faults: TFaults): T =>
    new Proxy(target, {
      get: (object, key) => {
        const original = Reflect.get(object, key) as unknown;
        const fault = faults[String(key)];
        if (!fault || typeof original !== "function") return original;
        return async (...args: unknown[]) => {
          if (fault.skip) fault.skip -= 1;
          else if (fault.times > 0) {
            fault.times -= 1;
            if (fault.replyLost) await (original as (...a: unknown[]) => Promise<unknown>)(...args);
            throw new Error(CONNECTION_LOST);
          }
          return (original as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      }
    });

  // Run scan, the scheduler and the worker over one job. Every run dies before it starts unless KMS works.
  const queued = async (
    discoveryType: string,
    {
      faults = {},
      kmsWorks = false,
      project = { orgId: "org-1" }
    }: {
      faults?: TFaults;
      kmsWorks?: boolean;
      project?: { orgId: string } | null;
    } = {}
  ) => {
    const world = await database();
    await world.seed("job-1", { name: "scan", discoveryType, targetConfig: JSON.stringify({ connectionIds: [] }) });
    const dal = withFaults(world.dal, faults);
    const waiting: TQueuedJob[] = [];
    const queueJobs = new Map<string, TQueuedJob>();
    const queueUnreadable = { current: false };
    let addResult: Promise<void> = Promise.resolve();
    const start = vi.fn<(name: QueueName, handler: (job: TQueuedJob) => Promise<void>) => void>();
    const { startPkiDiscoveryScanQueue, queuePkiDiscoveryScan, hasQueuedScan } = pkiDiscoveryQueueFactory({
      ...world.scanDeps,
      pkiDiscoveryConfigDAL: Object.assign(Object.create(dal) as typeof dal, {
        findDueForScan: async () => [await world.job()]
      }),
      // A replica that hasn't received the project yet has nothing.
      projectDAL: { findById: async (_id: string, tx?: unknown) => (tx === world.db ? project : undefined) },
      kmsDataKeyService: {
        getProjectCertificateKmsKeyId: async () => {
          if (!kmsWorks) throw new Error("KMS is unavailable.");
          return "kms-1";
        }
      },
      kmsKeyService: { encryptWithKmsKey: async () => vi.fn() },
      connectionAccessService: { findByIds: async () => [] },
      telemetryService: { sendPostHogEvents: async () => {} },
      queueService: {
        start,
        queue: async (_queue: QueueName, name: QueueJobs, data: unknown, { jobId }: { jobId: string }) => {
          // Redis holds the payload as JSON.
          const added = { name, data: JSON.parse(JSON.stringify(data)) as unknown };
          waiting.push(added);
          await addResult;
          queueJobs.set(jobId, added);
        },
        getJob: async (_queue: QueueName, jobId: string) => queueJobs.get(jobId),
        getUnfinishedJobIds: async () => {
          if (queueUnreadable.current) throw new Error("Redis connection lost");
          return [...queueJobs.keys()];
        }
      },
      cronJob: { register: vi.fn() }
    } as unknown as Parameters<typeof pkiDiscoveryQueueFactory>[0]);
    startPkiDiscoveryScanQueue();
    const [, work] = start.mock.calls.find(([name]) => name === QueueName.PkiDiscoveryScan) ?? [];
    const service = pkiDiscoveryServiceFactory({
      pkiDiscoveryConfigDAL: dal,
      pkiDiscoveryScanHistoryDAL: world.scanDeps.pkiDiscoveryScanHistoryDAL,
      projectPermissionService: { getProjectPermission: async () => ({ assert: vi.fn(), can: () => true }) },
      connectionAccessService: { findByIds: async () => [] },
      queuePkiDiscoveryScan,
      hasQueuedScan
    } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);
    const actor = { org: { id: "org-1" } } as unknown as TTriggerPkiDiscoveryScanDTO["actor"];
    const lastQueued = () => waiting[waiting.length - 1];
    const removeFromQueue = (job: TQueuedJob) =>
      queueJobs.forEach((waitingJob, id) => {
        if (waitingJob === job) queueJobs.delete(id);
      });
    return {
      ...world,
      service,
      actor,
      queueJobs,
      queueUnreadable,
      lastQueued,
      addsSettleWith: (result: Promise<void>) => {
        addResult = result;
      },
      click: async () => {
        vi.setSystemTime(Date.now() + 1000);
        await service.triggerScan({ discoveryId: "job-1", actor });
        return lastQueued();
      },
      schedule: async () => {
        await work?.({ name: QueueJobs.PkiDiscoveryScheduledScan });
        return lastQueued();
      },
      die: async (job: TQueuedJob) => {
        await expect(work?.(job)).rejects.toThrow();
        removeFromQueue(job);
      },
      // As the queue does, forgets the job however it ended.
      work: async (job: TQueuedJob) => {
        const result = await Promise.resolve(work?.(job)).then(
          () => null,
          (error: Error) => error
        );
        removeFromQueue(job);
        return result;
      }
    };
  };

  const useMovableClock = () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
  };
  const minutesPass = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60 * 1000);

  describe.each([PkiDiscoveryType.Network, PkiDiscoveryType.LinuxServer])(
    "a %s run queued with a claim only fails its own",
    (discoveryType) => {
      useMovableClock();

      test("a scheduled run that dies first leaves the manual scan's claim, which its own run then fails", async () => {
        const { schedule, click, die, job } = await queued(discoveryType);
        const scheduled = await schedule();
        const manual = await click();
        const claimed = await job();
        expect(claimed).toMatchObject({ lastScanStatus: Pending });

        await die(scheduled);
        expect(await job()).toEqual({ ...claimed, updatedAt: expect.any(Date) as Date });

        await die(manual);
        expect(await job()).toMatchObject({ lastScanStatus: Failed });
      });

      test("a manual run that dies first fails its claim, and the scheduled run still records its own failure", async () => {
        const { dal, schedule, click, die, job } = await queued(discoveryType);
        const scheduled = await schedule();
        await die(await click());
        expect(await job()).toMatchObject({ lastScanStatus: Failed });
        await dal.updateById("job-1", { lastScanMessage: null });

        await die(scheduled);

        expect(await job()).toMatchObject({ lastScanStatus: Failed, lastScanMessage: expect.any(String) as string });
      });

      test("a late release of the first manual claim leaves the second one", async () => {
        const { click, die, job, addsSettleWith, lastQueued } = await queued(discoveryType);
        const { promise, reject } = Promise.withResolvers<void>();
        addsSettleWith(promise);
        const firstClick = click();
        await vi.waitFor(() => expect(lastQueued()).toBeDefined());
        await die(lastQueued());
        addsSettleWith(Promise.resolve());
        await click();
        const claimed = await job();
        expect(claimed).toMatchObject({ lastScanStatus: Pending });

        reject(new Error("Redis connection lost"));
        await expect(firstClick).rejects.toThrow("Redis connection lost");

        expect(await job()).toEqual({ ...claimed, updatedAt: expect.any(Date) as Date });
      });

      test("a retry of a queued run fails its own claim again, but not a later one", async () => {
        const { click, die, job } = await queued(discoveryType);
        const first = await click();
        await die(first);
        await die(first);
        expect(await job()).toMatchObject({ lastScanStatus: Failed });
        await click();
        const claimed = await job();

        await die(first);

        expect(await job()).toEqual({ ...claimed, updatedAt: expect.any(Date) as Date });
      });

      test("a run the previous release queued carries no claim and still fails the Pending job", async () => {
        const { click, die, job } = await queued(discoveryType);
        await click();

        await die({ name: QueueJobs.PkiDiscoveryRunScan, data: { discoveryId: "job-1" } });

        expect(await job()).toMatchObject({ lastScanStatus: Failed });
      });
    }
  );

  describe("no exit of a claimed scan leaves the job Pending or Running", () => {
    useMovableClock();
    const types = [PkiDiscoveryType.Network, PkiDiscoveryType.LinuxServer];
    const exits: [string, { faults: TFaults; kmsWorks?: boolean }][] = [
      ["the worker can't look the job up", { faults: { findById: { times: 1, skip: 1 } } }],
      ["a read before the run starts fails", { faults: {} }],
      ["recording the failure fails too", { faults: { transaction: { times: 2 } } }],
      ["the run can't be started", { faults: { transaction: { times: 1 } }, kmsWorks: true }],
      [
        "the run starts but the reply is lost",
        { faults: { transaction: { times: 1, replyLost: true } }, kmsWorks: true }
      ]
    ];

    test.each(types.flatMap((type) => exits.map(([exit, options]) => [type, exit, options] as const)))(
      "a %s scan: %s",
      async (type, _exit, { faults, kmsWorks }) => {
        const w = await queued(type, { faults: structuredClone(faults), kmsWorks });
        const claimed = await w.click();

        expect(await w.work(claimed)).toBeInstanceOf(Error);

        expect(await w.job()).toMatchObject({
          lastScanStatus: Failed,
          lastScanMessage: "The scan failed unexpectedly. The next scan checks it again."
        });
        const runs = await w.db.table(TableName.PkiDiscoveryScanHistory).select("status");
        expect(runs.filter(({ status }: { status: string }) => status === Running)).toEqual([]);
        await expect(w.click()).resolves.toBeDefined();
      }
    );

    test("a job of a type this release can't scan", async () => {
      const w = await queued("a-newer-type");
      await w.work(await w.click());

      expect(await w.job()).toMatchObject({
        lastScanStatus: Failed,
        lastScanMessage: "Unsupported discovery type: a-newer-type"
      });
    });

    test("keeps the executor's own message", async () => {
      const w = await queued(PkiDiscoveryType.LinuxServer, { project: null });
      await w.work(await w.click());

      expect((await w.job())?.lastScanMessage).toBe(
        "The scan did not run because this discovery job is scheduled for deletion."
      );
    });

    test("a finished run whose reply was lost stays finished", async () => {
      const w = await queued(PkiDiscoveryType.LinuxServer, {
        kmsWorks: true,
        faults: { transaction: { times: 1, skip: 1, replyLost: true } }
      });
      await w.work(await w.click());

      expect(await w.job()).toMatchObject({ lastScanStatus: Completed, lastScanMessage: null });
    });

    test("a queue add that fails while the claim can't be released at first", async () => {
      const w = await queued(PkiDiscoveryType.LinuxServer, { faults: { releaseScanClaim: { times: 2 } } });
      const refused = Promise.reject(new Error("Redis connection lost"));
      refused.catch(() => {});
      w.addsSettleWith(refused);

      await expect(w.click()).rejects.toThrow("Redis connection lost");

      expect((await w.job())?.lastScanStatus).toBeNull();
    });
  });

  describe("taking over the job's own Pending claim", () => {
    useMovableClock();
    const IN_PROGRESS = "A scan is already in progress for this discovery job.";
    // What a process that dies between the claim and the queue add leaves behind.
    const abandoned = async (options?: Parameters<typeof queued>[1]) => {
      const w = await queued(PkiDiscoveryType.LinuxServer, options);
      await w.dal.claimScanSlot("job-1", "project-1");
      return w;
    };
    const getJob = (w: Awaited<ReturnType<typeof queued>>) =>
      w.service.getDiscovery({ discoveryId: "job-1", actor: w.actor } as Parameters<typeof w.service.getDiscovery>[0]);

    test("Run scan starts a scan once no queue job is left to run it, and the job offers it", async () => {
      const w = await abandoned();
      minutesPass(2);

      expect(await getJob(w)).toMatchObject({
        scanInFlight: false,
        lastScanStatus: Failed,
        lastScanMessage: "The last scan stopped before it finished"
      });
      await expect(w.click()).resolves.toMatchObject({ name: QueueJobs.PkiDiscoveryRunScan });
      expect(await getJob(w)).toMatchObject({ scanInFlight: true, lastScanStatus: Pending });
    });

    test("the daily pass scans the job, and a run that dies before it starts still fails the job", async () => {
      const w = await abandoned();
      minutesPass(2);

      const scheduled = await w.schedule();
      expect(scheduled).toMatchObject({ name: QueueJobs.PkiDiscoveryRunScan });
      expect(await getJob(w)).toMatchObject({ scanInFlight: true });

      await w.die(scheduled);
      const job = await w.job();
      expect(job?.lastScanStatus).toBe(Failed);
      expect(job?.lastScanMessage).toEqual(expect.any(String));
    });

    test("the daily pass leaves the job alone while its claim's scan is queued or the queue can't be read", async () => {
      const w = await queued(PkiDiscoveryType.LinuxServer);
      const own = await w.click();
      minutesPass(120);
      expect(await w.schedule()).toBe(own);

      w.queueJobs.clear();
      w.queueUnreadable.current = true;
      expect(await w.schedule()).toBe(own);
    });

    test("two takeovers at once start one scan", async () => {
      const w = await abandoned();
      minutesPass(2);
      const trigger = () => w.service.triggerScan({ discoveryId: "job-1", actor: w.actor });

      const clicks = await Promise.allSettled([trigger(), trigger()]);

      expect(clicks.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(clicks.find(({ status }) => status === "rejected")).toMatchObject({ reason: { message: IN_PROGRESS } });
    });

    test("is refused while the claim is too young to have its queue job yet", async () => {
      const w = await abandoned();

      await expect(w.click()).rejects.toThrow(IN_PROGRESS);
    });

    test("is refused while the scan waits for a worker, however long", async () => {
      const w = await queued(PkiDiscoveryType.LinuxServer);
      await w.click();
      minutesPass(120);

      await expect(w.click()).rejects.toThrow(IN_PROGRESS);
    });

    type TWorld = Awaited<ReturnType<typeof queued>>;
    const scanState = (w: TWorld) =>
      w.service.getScanState({ projectId: "project-1", actor: w.actor } as Parameters<
        typeof w.service.getScanState
      >[0]);
    // What origin/main's claimScanSlot and queuePkiDiscoveryScan write: the status alone, and a job ID with the time the
    // job was added.
    const previousReleaseClaims = (w: TWorld) =>
      w.db.table(TableName.PkiDiscoveryConfig).where({ id: "job-1" }).update({ lastScanStatus: Pending });
    const previousReleaseQueues = (w: TWorld) =>
      w.queueJobs.set(`pki-discovery-scan-job-1-${Date.now()}`, {
        name: QueueJobs.PkiDiscoveryRunScan,
        data: { discoveryId: "job-1" }
      });
    // A job this release scanned, so lastScanQueuedAt still holds that scan's time when the previous release claims it.
    const scannedByThisRelease = async () => {
      const w = await queued(PkiDiscoveryType.LinuxServer);
      await w.work(await w.click());
      minutesPass(30);
      return w;
    };

    test("is refused for a scan the previous release queued, however long it waits", async () => {
      const w = await scannedByThisRelease();
      await previousReleaseClaims(w);
      previousReleaseQueues(w);
      minutesPass(120);

      expect(await getJob(w)).toMatchObject({ scanInFlight: true, lastScanStatus: Pending });
      await expect(w.click()).rejects.toThrow(IN_PROGRESS);
    });

    test("is refused while the previous release is between its claim and its queue add", async () => {
      const w = await scannedByThisRelease();
      await previousReleaseClaims(w);

      await expect(w.click()).rejects.toThrow(IN_PROGRESS);
    });

    test("is refused when the previous release claims the job again after the queue was read", async () => {
      const w = await abandoned();
      minutesPass(2);
      const { lastScanQueuedAt } = (await w.job()) as TPkiDiscoveryConfigs;
      const proof = {
        discoveryId: "job-1",
        claimedAt: lastScanQueuedAt as Date,
        unchangedSince: new Date(Date.now() - 60_000)
      };
      await previousReleaseClaims(w);

      expect(await w.dal.claimScanSlot("job-1", "project-1", { abandonedClaims: [proof] })).toBeNull();
    });

    test("is refused while a scheduled scan of the job waits for a worker", async () => {
      const w = await abandoned();
      minutesPass(2);
      w.queueJobs.set("pki-discovery-scan-job-1", { name: QueueJobs.PkiDiscoveryRunScan });

      await expect(w.click()).rejects.toThrow(IN_PROGRESS);
    });

    test("is refused when the queue can't be read", async () => {
      const w = await abandoned();
      minutesPass(2);
      w.queueUnreadable.current = true;

      await expect(w.click()).rejects.toThrow(IN_PROGRESS);
    });

    test("is refused for a claim that never had a time, on a job only the previous release scanned", async () => {
      const w = await queued(PkiDiscoveryType.LinuxServer);
      await previousReleaseClaims(w);
      minutesPass(120);

      await expect(w.click()).rejects.toThrow(IN_PROGRESS);
    });

    test("scan-state, the other job's response and its Run scan agree once a claim is abandoned", async () => {
      const w = await abandoned();
      await w.seed("job-2", {
        discoveryType: PkiDiscoveryType.LinuxServer,
        targetConfig: JSON.stringify({ connectionIds: [] })
      });
      const query = { discoveryId: "job-2", actor: w.actor };
      const other = () => w.service.getDiscovery(query as Parameters<typeof w.service.getDiscovery>[0]);

      expect(await scanState(w)).toMatchObject({ inFlightDiscoveryIds: ["job-1"], runningDiscoveryIds: [] });
      expect((await other()).otherScanInFlight).toBe(true);
      await expect(w.service.triggerScan(query)).rejects.toThrow(
        "Another discovery job is running or waiting to start a scan."
      );
      minutesPass(2);

      expect(await scanState(w)).toMatchObject({ inFlightDiscoveryIds: [], runningDiscoveryIds: [] });
      expect((await other()).otherScanInFlight).toBe(false);
      await expect(w.service.triggerScan(query)).resolves.toBeDefined();
    });

    test("a poll of scan-state looks a queue job up only for a claim old enough to be abandoned", async () => {
      const w = await queued(PkiDiscoveryType.LinuxServer);
      await w.click();
      const lookUp = vi.spyOn(w.queueJobs, "get");
      const listAll = vi.spyOn(w.queueJobs, "keys");

      await scanState(w);
      expect(lookUp).not.toHaveBeenCalled();

      minutesPass(5);
      await scanState(w);
      expect(lookUp).toHaveBeenCalledTimes(1);

      await w.start(new Date());
      minutesPass(5);
      await scanState(w);
      expect(lookUp).toHaveBeenCalledTimes(1);
      expect(listAll).not.toHaveBeenCalled();
    });

    test("is refused while another job in the project scans, and names that as the reason", async () => {
      const w = await abandoned();
      minutesPass(2);
      await w.seed("job-2", { lastScanStatus: Running, lastScanQueuedAt: new Date() });

      await expect(w.click()).rejects.toThrow(
        "Another discovery job is running or waiting to start a scan. Wait for it to finish, then try again."
      );
    });

    test("a failed queue add gives the claim back, and it can still be taken over", async () => {
      const w = await abandoned();
      minutesPass(2);
      const refused = Promise.reject(new Error("Redis connection lost"));
      refused.catch(() => {});
      w.addsSettleWith(refused);
      await expect(w.click()).rejects.toThrow("Redis connection lost");
      w.addsSettleWith(Promise.resolve());
      minutesPass(2);

      await expect(w.click()).resolves.toBeDefined();
    });
  });

  describe("lastFinishedScan in scan-state", () => {
    useMovableClock();
    const marker = async (w: Awaited<ReturnType<typeof queued>>) => {
      const query = { projectId: "project-1", actor: w.actor } as Parameters<typeof w.service.getScanState>[0];
      return (await w.service.getScanState(query)).lastFinishedScan;
    };

    test("is null until a job is scanned, and stays the same while nothing happens", async () => {
      const w = await queued(PkiDiscoveryType.LinuxServer, { kmsWorks: true });
      expect(await marker(w)).toBeNull();

      await w.work(await w.click());
      const first = await marker(w);
      minutesPass(5);

      expect(first).toEqual(expect.any(String));
      expect(await marker(w)).toBe(first);
    });

    test.each([
      ["completed scans", true],
      ["scans that failed before they started", false]
    ])("changes for each of two %s that start and end between polls", async (_case, kmsWorks) => {
      const w = await queued(PkiDiscoveryType.LinuxServer, { kmsWorks });
      const seen = [await marker(w)];
      for (let scan = 0; scan < 2; scan += 1) {
        // eslint-disable-next-line no-await-in-loop
        const job = await w.schedule();
        minutesPass(1);
        // eslint-disable-next-line no-await-in-loop
        await w.work(job);
        // eslint-disable-next-line no-await-in-loop
        seen.push(await marker(w));
      }

      expect(new Set(seen).size).toBe(3);
    });

    test("changes when an older run ends beside the newer one its job shows", async () => {
      const w = await queued(PkiDiscoveryType.LinuxServer);
      const older = await w.start(hoursAgo(21));
      await w.start(hoursAgo(1));
      const before = await marker(w);
      minutesPass(1);

      await finishScanRun({ ...run, discoveryId: "job-1", scanHistoryId: older }, w.scanDeps);

      expect(await marker(w)).not.toBe(before);
    });

    test("changes when a job other than the one written last records an outcome with an earlier time", async () => {
      const w = await queued(PkiDiscoveryType.LinuxServer);
      await w.seed("job-2", { lastScanStatus: Completed, updatedAt: hoursAgo(-1) });
      const own = await w.start(hoursAgo(1));
      const before = await marker(w);
      minutesPass(1);

      await finishScanRun({ ...run, discoveryId: "job-1", scanHistoryId: own }, w.scanDeps);

      expect(await marker(w)).not.toBe(before);
    });
  });

  describe("a scan that was lost", () => {
    const LOST = { status: Failed, errorMessage: "The last scan stopped before it finished" };
    const read = async (w: Awaited<ReturnType<typeof queued>>) => {
      const query = { discoveryId: "job-1", actor: w.actor };
      const { scans } = await w.service.getScanHistory(query as Parameters<typeof w.service.getScanHistory>[0]);
      const job = await w.service.getDiscovery(query as Parameters<typeof w.service.getDiscovery>[0]);
      return { job, scans, latest: await w.service.getLatestScan(query) };
    };
    const running = async (hours: number) => {
      const w = await queued(PkiDiscoveryType.LinuxServer);
      const id = await w.start(hoursAgo(hours));
      return { w, id };
    };

    test("is failed with the same reason on the job, in its history and as its latest run, without an end time", async () => {
      const { w } = await running(21);

      const { job, scans, latest } = await read(w);

      expect(job).toMatchObject({
        lastScanStatus: LOST.status,
        lastScanMessage: LOST.errorMessage,
        scanInFlight: false
      });
      expect(scans).toHaveLength(1);
      expect(scans[0]).toMatchObject({ ...LOST, completedAt: null });
      expect(latest).toMatchObject({ ...LOST, completedAt: null });
    });

    test("is still running in all three before the cutoff", async () => {
      const { w } = await running(19);

      const { job, scans, latest } = await read(w);

      expect(job).toMatchObject({ lastScanStatus: Running, scanInFlight: true });
      expect(scans[0].status).toBe(Running);
      expect(latest?.status).toBe(Running);
    });

    test("stays failed in the history after a newer run completes", async () => {
      const { w, id: lost } = await running(21);
      const newer = await w.start(hoursAgo(1));
      await finishScanRun({ ...run, discoveryId: "job-1", scanHistoryId: newer }, w.scanDeps);

      const { job, scans } = await read(w);

      expect(job.lastScanStatus).toBe(Completed);
      expect(scans.map(({ id, status }) => [id, status])).toEqual([
        [newer, Completed],
        [lost, Failed]
      ]);
    });

    describe("replaced by a newer run within hours, because its worker died and the queue restarted it", () => {
      const replaced = async () => {
        const { w, id: older } = await running(3);
        await w.db
          .table(TableName.PkiDiscoveryScanHistory)
          .where({ id: older })
          .update({ createdAt: hoursAgo(3) } as never);
        const newer = await w.start(hoursAgo(2));
        const page = async (offset: number) => {
          const { scans } = await w.service.getScanHistory({
            discoveryId: "job-1",
            actor: w.actor,
            offset,
            limit: 1
          } as Parameters<typeof w.service.getScanHistory>[0]);
          return scans;
        };
        return { w, older, newer, page };
      };

      test("is failed as soon as the newer one starts, on its own history page too", async () => {
        const { w, older, newer, page } = await replaced();

        const { job, latest } = await read(w);

        expect(job).toMatchObject({ lastScanStatus: Running, scanInFlight: true });
        expect(latest).toMatchObject({ id: newer, status: Running });
        expect(await page(0)).toMatchObject([{ id: newer, status: Running }]);
        expect(await page(1)).toMatchObject([{ id: older, ...LOST, completedAt: null }]);
      });

      test("is still running when the job names it, because two scans that start together can save in either order", async () => {
        const { w, older, page } = await replaced();
        await w.dal.updateById("job-1", { lastScanJobId: older });

        expect((await read(w)).job).toMatchObject({ lastScanStatus: Running, scanInFlight: true });
        expect(await page(1)).toMatchObject([{ id: older, status: Running }]);
      });

      test("stays failed after the newer one completes", async () => {
        const { w, older, newer, page } = await replaced();
        await finishScanRun({ ...run, discoveryId: "job-1", scanHistoryId: newer }, w.scanDeps);

        expect((await read(w)).job.lastScanStatus).toBe(Completed);
        expect(await page(1)).toMatchObject([{ id: older, ...LOST }]);
      });

      test("shows its real result if it finishes after all", async () => {
        const { w, older, page } = await replaced();
        await finishScanRun({ ...run, discoveryId: "job-1", scanHistoryId: older }, w.scanDeps);

        expect(await page(1)).toMatchObject([{ id: older, status: Completed, errorMessage: null }]);
      });
    });

    test("shows its real result if it finishes after all", async () => {
      const { w, id } = await running(21);
      await finishScanRun({ ...run, discoveryId: "job-1", scanHistoryId: id }, w.scanDeps);

      const { job, latest } = await read(w);

      expect(job.lastScanStatus).toBe(Completed);
      expect(latest?.status).toBe(Completed);
    });

    test("a run the previous release started and whose job was edited since is the same on both", async () => {
      const { w, id } = await running(21);
      await w.dal.updateById("job-1", { lastScanQueuedAt: null });

      const { job, latest } = await read(w);

      expect(latest?.id).toBe(id);
      expect(latest?.status).toBe(job.lastScanStatus);
    });
  });

  describe("when a job last scanned, from its history", () => {
    // Hours ago. The job's own lastScannedAt is what the previous release left there.
    test.each([
      ["failed, never completed", 2, [["failed", 2, 0]], null, null],
      [
        "completed at 50, then failed",
        2,
        [
          ["completed", 50, 0],
          ["failed", 2, 0]
        ],
        50,
        50
      ],
      [
        "completed at 5, then threw",
        5,
        [
          ["completed", 5, 0],
          ["failed", 1, 0]
        ],
        5,
        5
      ],
      ["pending after a failure", 2, [["failed", 2, 0]], null, null],
      [
        "running after a failure",
        2,
        [
          ["completed", 90, 0],
          ["failed", 2, 0],
          ["running", null, 0]
        ],
        90,
        null
      ],
      ["completed", 3, [["completed", 3, 0]], 3, 3],
      ["completed in part", 1, [["completed", 1, 1]], 1, null],
      [
        "completed in full, then in part",
        1,
        [
          ["completed", 10, 0],
          ["completed", 1, 2]
        ],
        1,
        10
      ],
      ["never scanned", null, [], null, null]
    ] as [string, number | null, [string, number | null, number][], number | null, number | null][])(
      "%s",
      async (_case, column, runs, lastCompleted, lastFull) => {
        const w = await database();
        await w.seed("job-1", { lastScannedAt: column === null ? null : hoursAgo(column) });
        const at = (hours: number | null) =>
          hours === null ? null : new Date(Math.floor(Date.now() / 1e6) * 1e6 - hours * 3_600_000);
        const rows = runs.map(([status, hours, targetsFailedCount], index) => ({
          id: `run-${index}`,
          discoveryConfigId: "job-1",
          status,
          completedAt: at(hours),
          createdAt: at(hours ?? 0),
          targetsFailedCount
        }));
        if (rows.length > 0) await w.db.table(TableName.PkiDiscoveryScanHistory).insert(rows as never);

        const times = await w.dal.findScanTimes(["job-1"], w.db);

        expect(times.get("job-1")).toEqual({ lastCompletedAt: at(lastCompleted), lastFullScanAt: at(lastFull) });
      }
    );
  });
});
