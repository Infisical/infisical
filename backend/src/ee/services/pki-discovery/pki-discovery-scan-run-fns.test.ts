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
    vi.mocked(scanDeps.pkiDiscoveryScanHistoryDAL.create).mockResolvedValue({ id: "scan-1" } as never);
    const startedAt = new Date("2026-12-18T00:00:00Z");

    await startScanRun("discovery-1", startedAt, scanDeps);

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

  test("starts the manual scan cooldown only when the run completed", async () => {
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

  test("returns failed and partial targets first, caps the list and reports the total", () => {
    const complete = Array.from({ length: MAX_SCANNED_TARGETS_IN_RESPONSE + 10 }, (_, index) =>
      target(`region-${index}`, PkiDiscoveryScannedTargetStatus.Complete)
    );
    const scannedTargets = [
      ...complete,
      target("eu-west-1", PkiDiscoveryScannedTargetStatus.Partial),
      target("ap-southeast-2", PkiDiscoveryScannedTargetStatus.Failed)
    ];

    const summary = summarizeScannedTargets({ id: "scan-1", scannedTargets });

    expect(summary.scannedTargetsCount).toBe(scannedTargets.length);
    expect(summary.scannedTargets).toHaveLength(MAX_SCANNED_TARGETS_IN_RESPONSE);
    expect(summary.scannedTargets?.slice(0, 3).map(({ region }) => region)).toEqual([
      "ap-southeast-2",
      "eu-west-1",
      "region-0"
    ]);
  });

  test("leaves a scan that recorded no targets without a count", () => {
    expect(summarizeScannedTargets({ id: "scan-1", scannedTargets: null })).toMatchObject({
      scannedTargets: null,
      scannedTargetsCount: null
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
    const db = knex({ client: SqliteClient, connection: { filename: ":memory:" }, useNullAsDefault: true });
    connections.push(db);
    await db.raw(`CREATE TABLE ${TableName.PkiDiscoveryConfig} (
      "id" TEXT PRIMARY KEY, "projectId" TEXT, "name" TEXT, "discoveryType" TEXT, "targetConfig" TEXT,
      "isActive" INTEGER DEFAULT 1, "lastScanStatus" TEXT, "lastScanJobId" TEXT, "lastScanMessage" TEXT,
      "lastScannedAt" INTEGER, "lastScanQueuedAt" INTEGER, "updatedAt" INTEGER)`);
    await db.raw(`CREATE TABLE ${TableName.PkiDiscoveryScanHistory} (
      "id" TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))), "discoveryConfigId" TEXT, "startedAt" INTEGER,
      "completedAt" INTEGER, "status" TEXT, "errorMessage" TEXT, "scannedTargets" TEXT, "targetsScannedCount" INTEGER,
      "certificatesFoundCount" INTEGER, "installationsFoundCount" INTEGER, "installationsRemovedCount" INTEGER)`);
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
    return { db, dal, scanDeps, seed, job, history };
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
        lastScannedAt: run.completedAt.getTime()
      }
    },
    {
      ends: "fails",
      status: Failed,
      end: (scanHistoryId: string, { scanDeps }: TDatabase) =>
        failScanRun("job-1", { scanHistoryId }, new Error("Access denied."), scanDeps),
      written: { lastScanStatus: Failed, lastScanMessage: "Access denied.", lastScannedAt: null }
    }
  ])("a run that $ends", ({ status, end, written }) => {
    test("writes its result to the job while the job names it", async () => {
      const world = await database();
      await world.seed("job-1");
      const own = await startScanRun("job-1", hoursAgo(1), world.scanDeps);

      await end(own, world);

      expect(await world.job()).toMatchObject({ lastScanJobId: own, ...written });
      expect(await world.history(own)).toMatchObject({ status });
    });

    test("leaves the newer run's state alone, so other scans in the project still wait for it", async () => {
      const world = await database();
      await world.seed("job-1");
      await world.seed("job-2");
      const older = await startScanRun("job-1", hoursAgo(21), world.scanDeps);
      const newer = await startScanRun("job-1", hoursAgo(1), world.scanDeps);
      const before = await world.job();

      await end(older, world);

      expect(await world.job()).toEqual(before);
      expect(before).toMatchObject({ lastScanStatus: Running, lastScanJobId: newer });
      expect(await world.dal.claimScanSlot("job-2", "project-1")).toBeNull();
      expect(await world.history(older)).toMatchObject({ status });
      expect(await world.history(newer)).toMatchObject({ status: Running });
    });

    test("leaves a job claimed again as Pending alone before its new run starts", async () => {
      const world = await database();
      await world.seed("job-1");
      const older = await startScanRun("job-1", hoursAgo(21), world.scanDeps);
      expect(await world.dal.claimScanSlot("job-1", "project-1")).toBeInstanceOf(Date);
      const before = await world.job();

      await end(older, world);

      expect(await world.job()).toEqual(before);
      expect(await world.history(older)).toMatchObject({ status });
    });

    test("writes its result after a claim over it was released", async () => {
      const world = await database();
      await world.seed("job-1");
      const own = await startScanRun("job-1", hoursAgo(21), world.scanDeps);
      const beforeClaim = await world.job();
      const claimedAt = await world.dal.claimScanSlot("job-1", "project-1");
      await world.dal.releaseScanClaim("job-1", claimedAt as Date, beforeClaim as TPkiDiscoveryConfigs);

      await end(own, world);

      expect(await world.job()).toMatchObject({ lastScanJobId: own, ...written });
    });

    test("ends quietly when the job was deleted during the scan", async () => {
      const world = await database();
      await world.seed("job-1");
      const own = await startScanRun("job-1", hoursAgo(1), world.scanDeps);
      await world.db.table(TableName.PkiDiscoveryScanHistory).delete();
      await world.db.table(TableName.PkiDiscoveryConfig).delete();

      await expect(end(own, world)).resolves.toBeUndefined();

      expect(await world.job()).toBeUndefined();
      expect(await world.history(own)).toBeUndefined();
    });

    test("leaves alone a newer run the previous release started", async () => {
      const world = await database();
      await world.seed("job-1");
      const older = await startScanRun("job-1", hoursAgo(21), world.scanDeps);
      await startOnPreviousRelease(world, "previous-release-run");
      const before = await world.job();

      await end(older, world);

      expect(await world.job()).toEqual(before);
    });

    test("writes its result over one the previous release wrote for an older run", async () => {
      const world = await database();
      await world.seed("job-1");
      const own = await startScanRun("job-1", hoursAgo(1), world.scanDeps);
      await world.dal.updateById("job-1", { lastScanStatus: Failed, lastScanMessage: "An older run's failure." });

      await end(own, world);

      expect(await world.job()).toMatchObject({ lastScanJobId: own, ...written });
    });
  });

  describe("a run that died before it started", () => {
    const die = ({ scanDeps }: TDatabase, claimedAt: Date | null = null) =>
      failScanRun("job-1", { claimedAt }, new Error("KMS is unavailable."), scanDeps);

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

      expect(await world.job()).toEqual(before);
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
      const { scanDeps, job, release } = await claimed();
      await startScanRun("job-1", hoursAgo(0), scanDeps);
      const before = await job();

      await release();

      expect(await job()).toEqual(before);
    });
  });

  describe.each([PkiDiscoveryType.Network, PkiDiscoveryType.LinuxServer])(
    "a %s run queued with a claim only fails its own",
    (discoveryType) => {
      type TQueuedJob = { name: QueueJobs; data?: unknown };

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      // Run scan, the scheduler and the worker over one job, with every run dying before it starts.
      const queued = async () => {
        const world = await database();
        await world.seed("job-1", { name: "scan", discoveryType });
        const waiting: TQueuedJob[] = [];
        let addResult: Promise<void> = Promise.resolve();
        const start = vi.fn<(name: QueueName, handler: (job: TQueuedJob) => Promise<void>) => void>();
        const { startPkiDiscoveryScanQueue, queuePkiDiscoveryScan } = pkiDiscoveryQueueFactory({
          ...world.scanDeps,
          pkiDiscoveryConfigDAL: { ...world.dal, findDueForScan: async () => [await world.job()] },
          projectDAL: { findById: async () => ({ orgId: "org-1" }) },
          kmsDataKeyService: {
            getProjectCertificateKmsKeyId: async () => {
              throw new Error("KMS is unavailable.");
            }
          },
          queueService: {
            start,
            queue: async (_queue: QueueName, name: QueueJobs, data: unknown) => {
              // Redis holds the payload as JSON.
              waiting.push({ name, data: JSON.parse(JSON.stringify(data)) as unknown });
              await addResult;
            }
          },
          cronJob: { register: vi.fn() }
        } as unknown as Parameters<typeof pkiDiscoveryQueueFactory>[0]);
        startPkiDiscoveryScanQueue();
        const [, work] = start.mock.calls.find(([name]) => name === QueueName.PkiDiscoveryScan) ?? [];
        const service = pkiDiscoveryServiceFactory({
          pkiDiscoveryConfigDAL: world.dal,
          projectPermissionService: { getProjectPermission: async () => ({ assert: vi.fn() }) },
          queuePkiDiscoveryScan
        } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);
        const actor = { org: { id: "org-1" } } as unknown as TTriggerPkiDiscoveryScanDTO["actor"];
        const lastQueued = () => waiting[waiting.length - 1];
        return {
          ...world,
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
          }
        };
      };

      test("a scheduled run that dies first leaves the manual scan's claim, which its own run then fails", async () => {
        const { schedule, click, die, job } = await queued();
        const scheduled = await schedule();
        const manual = await click();
        const claimed = await job();
        expect(claimed).toMatchObject({ lastScanStatus: Pending });

        await die(scheduled);
        expect(await job()).toEqual(claimed);

        await die(manual);
        expect(await job()).toMatchObject({ lastScanStatus: Failed });
      });

      test("a manual run that dies first fails its claim, and the scheduled run still records its own failure", async () => {
        const { dal, schedule, click, die, job } = await queued();
        const scheduled = await schedule();
        await die(await click());
        expect(await job()).toMatchObject({ lastScanStatus: Failed });
        await dal.updateById("job-1", { lastScanMessage: null });

        await die(scheduled);

        expect(await job()).toMatchObject({ lastScanStatus: Failed, lastScanMessage: expect.any(String) as string });
      });

      test("a late release of the first manual claim leaves the second one", async () => {
        const { click, die, job, addsSettleWith, lastQueued } = await queued();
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

        expect(await job()).toEqual(claimed);
      });

      test("a retry of a queued run fails its own claim again, but not a later one", async () => {
        const { click, die, job } = await queued();
        const first = await click();
        await die(first);
        await die(first);
        expect(await job()).toMatchObject({ lastScanStatus: Failed });
        await click();
        const claimed = await job();

        await die(first);

        expect(await job()).toEqual(claimed);
      });

      test("a run the previous release queued carries no claim and still fails the Pending job", async () => {
        const { click, die, job } = await queued();
        await click();

        await die({ name: QueueJobs.PkiDiscoveryRunScan, data: { discoveryId: "job-1" } });

        expect(await job()).toMatchObject({ lastScanStatus: Failed });
      });
    }
  );
});
