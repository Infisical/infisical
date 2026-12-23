import { randomUUID } from "node:crypto";

import { Knex } from "knex";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { ProjectType, TableName, TPkiDiscoveryConfigsInsert } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";
import { pkiDiscoveryConfigDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-config-dal";
import { pkiDiscoveryScanHistoryDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-scan-history-dal";
import { failScanRun, finishScanRun, startScanRun } from "@app/ee/services/pki-discovery/pki-discovery-scan-run-fns";
import { PkiDiscoveryScanStatus, PkiDiscoveryType } from "@app/ee/services/pki-discovery/pki-discovery-types";
import { daysToMillisecond } from "@app/lib/dates";

import { waitUntilBlockedBy } from "./testUtils/poll";

declare const testDb: Knex;

const dal = pkiDiscoveryConfigDALFactory(testDb as never);

const inFlightIds = async (projectId: string, tx: Knex) =>
  (await dal.findInFlightScans(projectId, tx)).map(({ id }) => id);

const DAY_MS = daysToMillisecond(1);
const hoursAgo = (hours: number) => new Date(Date.now() - (hours * DAY_MS) / 24);

describe("pki discovery configs due for scan (postgres)", { timeout: 60_000 }, () => {
  test("a config is due on the Nth UTC day after its last scan, whatever the time of day", async () => {
    const tx = await testDb.transaction();
    try {
      const {
        rows: [{ startOfTodayUtc }]
      } = await tx.raw<{ rows: { startOfTodayUtc: Date }[] }>(
        `SELECT date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS "startOfTodayUtc"`
      );
      const lastMomentOfDaysAgo = (days: number) => new Date(startOfTodayUtc.getTime() - (days - 1) * DAY_MS - 1);

      const seed = async (name: string, scanIntervalDays: number, lastScannedAt: Date) => {
        const [row] = await tx(TableName.PkiDiscoveryConfig)
          .insert({
            projectId: seedData1.project.id,
            name,
            discoveryType: PkiDiscoveryType.Network,
            targetConfig: JSON.stringify({ domains: ["example.com"], ports: "443" }),
            isAutoScanEnabled: true,
            scanIntervalDays
          })
          .returning("id");
        const { id } = row as { id: string };
        await tx(TableName.PkiDiscoveryScanHistory).insert({
          discoveryConfigId: id,
          status: PkiDiscoveryScanStatus.Completed,
          startedAt: lastScannedAt,
          completedAt: lastScannedAt
        });
        return id;
      };

      const dailyYesterday = await seed("due-daily-yesterday", 1, lastMomentOfDaysAgo(1));
      const dailyToday = await seed("due-daily-today", 1, startOfTodayUtc);
      const weeklySevenDaysAgo = await seed("due-weekly-seven-days-ago", 7, lastMomentOfDaysAgo(7));
      const weeklySixDaysAgo = await seed("due-weekly-six-days-ago", 7, lastMomentOfDaysAgo(6));

      const dueIds = new Set((await dal.findDueForScan(tx)).map((config) => config.id));

      expect(dueIds.has(dailyYesterday)).toBe(true);
      expect(dueIds.has(dailyToday)).toBe(false);
      expect(dueIds.has(weeklySevenDaysAgo)).toBe(true);
      expect(dueIds.has(weeklySixDaysAgo)).toBe(false);
    } finally {
      await tx.rollback();
    }
  });
});

describe("when a pki discovery job last scanned (postgres)", { timeout: 60_000 }, () => {
  const { Completed, Failed, Running } = PkiDiscoveryScanStatus;
  type TRun = { status: string; hours: number; failedTargets?: number };

  // `column` is the lastScannedAt the previous release left on the job, which it also wrote for a failed scan.
  const seedJob = async (tx: Knex, name: string, column: number | null, runs: TRun[], scanIntervalDays = 1) => {
    const [row] = await tx(TableName.PkiDiscoveryConfig)
      .insert({
        projectId: seedData1.project.id,
        name,
        discoveryType: PkiDiscoveryType.Network,
        targetConfig: JSON.stringify({ domains: ["example.com"], ports: "443" }),
        isAutoScanEnabled: true,
        scanIntervalDays,
        lastScannedAt: column === null ? null : hoursAgo(column)
      })
      .returning("id");
    const { id } = row as { id: string };
    if (runs.length > 0) {
      await tx(TableName.PkiDiscoveryScanHistory).insert(
        runs.map(({ status, hours, failedTargets = 0 }) => ({
          discoveryConfigId: id,
          status,
          startedAt: hoursAgo(hours),
          createdAt: hoursAgo(hours),
          completedAt: status === Running ? null : hoursAgo(hours),
          targetsFailedCount: failedTargets
        })) as never
      );
    }
    return id;
  };
  const toHours = (at?: Date | null) => (at ? Math.round((Date.now() - at.getTime()) / 3_600_000) : null);

  test.each([
    ["failed, never completed", 2, [{ status: Failed, hours: 2 }], null, null, true],
    [
      "completed long ago, then failed",
      2,
      [
        { status: Completed, hours: 90 },
        { status: Failed, hours: 2 }
      ],
      90,
      null,
      true
    ],
    [
      "completed in full, then in part",
      1,
      [
        { status: Completed, hours: 10 },
        { status: Completed, hours: 0, failedTargets: 1 }
      ],
      0,
      10,
      false
    ],
    [
      "running after a completed scan",
      0,
      [
        { status: Completed, hours: 72 },
        { status: Running, hours: 0 }
      ],
      72,
      null,
      true
    ],
    ["never scanned", null, [], null, null, true]
  ] as [string, number | null, TRun[], number | null, number | null, boolean][])(
    "%s",
    async (name, column, runs, lastCompleted, lastFull, due) => {
      const tx = await testDb.transaction();
      try {
        const id = await seedJob(tx, name, column, runs);

        const times = (await dal.findScanTimes([id], tx)).get(id);

        expect(toHours(times?.lastCompletedAt)).toBe(lastCompleted);
        expect(toHours(times?.lastFullScanAt)).toBe(lastFull);
        expect((await dal.findDueForScan(tx)).some((job) => job.id === id)).toBe(due);
      } finally {
        await tx.rollback();
      }
    }
  );

  test("the scan-state poll can use the (projectId, name) index", async () => {
    const tx = await testDb.transaction();
    try {
      await tx.raw("SET LOCAL enable_seqscan = off");
      const statements: { sql: string; bindings: unknown[] }[] = [];
      tx.on("query", (query: { sql: string; bindings: unknown[] }) => statements.push(query));
      await dal.findScanStates(seedData1.project.id, tx);
      const [{ sql, bindings }] = statements;
      const { rows } = await tx.raw<{ rows: { "QUERY PLAN": string }[] }>(
        `EXPLAIN ${sql.replace(/\$\d+/g, "?")}`,
        bindings as never
      );

      expect(rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("pki_discovery_configs_projectid_name_unique");
    } finally {
      await tx.rollback();
    }
  });

  test("both reads can use the history's (discoveryConfigId, createdAt) index", async () => {
    const tx = await testDb.transaction();
    try {
      const id = await seedJob(
        tx,
        "scan-times-plan",
        null,
        Array.from({ length: 500 }, (_, day) => ({ status: Completed, hours: day * 24 }))
      );
      // The table is too small in a test for the planner to prefer an index by itself.
      await tx.raw("SET LOCAL enable_seqscan = off");
      await tx.raw("SET LOCAL enable_bitmapscan = off");
      const statements: { sql: string; bindings: unknown[] }[] = [];
      tx.on("query", (query: { sql: string; bindings: unknown[] }) => statements.push(query));
      await dal.findScanTimes([id], tx);
      await dal.findDueForScan(tx);

      expect(statements).toHaveLength(2);
      for (const { sql, bindings } of statements.slice()) {
        // eslint-disable-next-line no-await-in-loop
        const { rows } = await tx.raw<{ rows: { "QUERY PLAN": string }[] }>(
          `EXPLAIN ${sql.replace(/\$\d+/g, "?")}`,
          bindings as never
        );
        const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
        expect(plan).toContain("pki_discovery_scan_history_discoveryconfigid_createdat_index");
        expect(plan).not.toContain("Sort");
      }
    } finally {
      await tx.rollback();
    }
  });
});

describe("pki discovery manual scan slot (postgres)", { timeout: 60_000 }, () => {
  test.each([
    [null, 1, true],
    [PkiDiscoveryScanStatus.Completed, 1, true],
    [PkiDiscoveryScanStatus.Failed, 1, true],
    [PkiDiscoveryScanStatus.Pending, 19, false],
    [PkiDiscoveryScanStatus.Running, 19, false],
    [PkiDiscoveryScanStatus.Pending, 21, true],
    [PkiDiscoveryScanStatus.Running, 21, true]
  ])("a job whose own scan has been %s for %i hours can be claimed: %s", async (lastScanStatus, hours, claimable) => {
    const tx = await testDb.transaction();
    try {
      await tx(TableName.PkiDiscoveryConfig)
        .where({ projectId: seedData1.project.id })
        .update({ lastScanStatus: PkiDiscoveryScanStatus.Completed });
      const [row] = await tx(TableName.PkiDiscoveryConfig)
        .insert({
          projectId: seedData1.project.id,
          name: `claim-${lastScanStatus ?? "never"}`,
          discoveryType: PkiDiscoveryType.Network,
          targetConfig: JSON.stringify({ domains: ["example.com"], ports: "443" }),
          lastScanStatus,
          lastScanQueuedAt: hoursAgo(hours)
        })
        .returning("id");
      const { id } = row as { id: string };
      expect(await inFlightIds(seedData1.project.id, tx)).toEqual(claimable ? [] : [id]);

      const claimed = await dal.claimScanSlot(id, seedData1.project.id, { tx });

      expect(Boolean(claimed)).toBe(claimable);
      expect((await dal.findById(id, tx))?.lastScanStatus).toBe(
        claimable ? PkiDiscoveryScanStatus.Pending : lastScanStatus
      );
      // The claim restarts the age, so a job claimed over a lost scan counts as in flight again.
      expect(await inFlightIds(seedData1.project.id, tx)).toEqual([id]);
    } finally {
      await tx.rollback();
    }
  });

  const seedJob = async (
    tx: Knex,
    name: string,
    lastScanStatus: string | null,
    age: { lastScanQueuedAt?: Date; updatedAt?: Date } = {}
  ) => {
    const [row] = await tx(TableName.PkiDiscoveryConfig)
      .insert({
        projectId: seedData1.project.id,
        name,
        discoveryType: PkiDiscoveryType.Network,
        targetConfig: JSON.stringify({ domains: ["example.com"], ports: "443" }),
        lastScanStatus,
        ...age
      } as TPkiDiscoveryConfigsInsert)
      .returning("id");
    return (row as { id: string }).id;
  };

  test("releasing a claim restores the earlier status only while the job is still pending on that claim", async () => {
    const tx = await testDb.transaction();
    try {
      const claimedAt = hoursAgo(1);
      const claim = { lastScanQueuedAt: claimedAt };
      const pending = await seedJob(tx, "release-pending", PkiDiscoveryScanStatus.Pending, claim);
      const running = await seedJob(tx, "release-running", PkiDiscoveryScanStatus.Running, claim);
      const claimedLater = await seedJob(tx, "release-claimed-later", PkiDiscoveryScanStatus.Pending, {
        lastScanQueuedAt: new Date(claimedAt.getTime() + 1)
      });

      const previous = {
        lastScanStatus: PkiDiscoveryScanStatus.Failed,
        lastScanQueuedAt: hoursAgo(30),
        updatedAt: new Date()
      };

      await dal.releaseScanClaim(pending, claimedAt, previous, tx);
      await dal.releaseScanClaim(running, claimedAt, previous, tx);
      await dal.releaseScanClaim(claimedLater, claimedAt, previous, tx);

      expect(await dal.findById(pending, tx)).toMatchObject({
        lastScanStatus: previous.lastScanStatus,
        lastScanQueuedAt: previous.lastScanQueuedAt
      });
      expect((await dal.findById(running, tx))?.lastScanStatus).toBe(PkiDiscoveryScanStatus.Running);
      expect((await dal.findById(claimedLater, tx))?.lastScanStatus).toBe(PkiDiscoveryScanStatus.Pending);
    } finally {
      await tx.rollback();
    }
  });

  test.each([
    [null, 1, false],
    [PkiDiscoveryScanStatus.Completed, 1, false],
    [PkiDiscoveryScanStatus.Failed, 1, false],
    [PkiDiscoveryScanStatus.Pending, 19, true],
    [PkiDiscoveryScanStatus.Running, 19, true],
    [PkiDiscoveryScanStatus.Pending, 21, false],
    [PkiDiscoveryScanStatus.Running, 21, false]
  ])(
    "another job whose scan has been %s for %i hours is reported in flight exactly when it refuses the claim: %s",
    async (otherStatus, hours, refused) => {
      const tx = await testDb.transaction();
      try {
        await tx(TableName.PkiDiscoveryConfig)
          .where({ projectId: seedData1.project.id })
          .update({ lastScanStatus: PkiDiscoveryScanStatus.Completed });
        const job = await seedJob(tx, "flag-job", null);
        const other = await seedJob(tx, "flag-other", otherStatus, { lastScanQueuedAt: hoursAgo(hours) });

        const inFlight = await inFlightIds(seedData1.project.id, tx);
        const claimed = await dal.claimScanSlot(job, seedData1.project.id, { tx });

        expect(inFlight).toEqual(refused ? [other] : []);
        expect(Boolean(claimed)).toBe(!refused);
      } finally {
        await tx.rollback();
      }
    }
  );

  test.each([
    ["an older release left Running for 19 hours", { updatedAt: hoursAgo(19) }, true],
    ["an older release left Running for 21 hours", { updatedAt: hoursAgo(21) }, false],
    ["was lost 21 hours ago, then written", { lastScanQueuedAt: hoursAgo(21), updatedAt: hoursAgo(1) }, false]
  ])("a job that %s counts as in flight: %s", async (_case, age, inFlight) => {
    const tx = await testDb.transaction();
    try {
      await tx(TableName.PkiDiscoveryConfig)
        .where({ projectId: seedData1.project.id })
        .update({ lastScanStatus: PkiDiscoveryScanStatus.Completed });
      const id = await seedJob(tx, "scan-age", PkiDiscoveryScanStatus.Running, age);

      expect(await inFlightIds(seedData1.project.id, tx)).toEqual(inFlight ? [id] : []);
      expect(Boolean(await dal.claimScanSlot(id, seedData1.project.id, { tx }))).toBe(!inFlight);
    } finally {
      await tx.rollback();
    }
  });

  test("an abandoned claim refuses neither its own job nor another, until something writes to the job", async () => {
    const tx = await testDb.transaction();
    try {
      await tx(TableName.PkiDiscoveryConfig)
        .where({ projectId: seedData1.project.id })
        .update({ lastScanStatus: PkiDiscoveryScanStatus.Completed });
      const claimedAt = hoursAgo(1);
      const state = { lastScanQueuedAt: claimedAt, updatedAt: claimedAt };
      const id = await seedJob(tx, "abandoned", PkiDiscoveryScanStatus.Pending, state);
      const other = await seedJob(tx, "beside-abandoned", null);
      const proof = { discoveryId: id, claimedAt, unchangedSince: new Date(Date.now() - 60_000) };
      const claim = (jobId: string, abandonedClaims = [proof]) =>
        dal.claimScanSlot(jobId, seedData1.project.id, { abandonedClaims, tx });
      const claimAndUndo = async (jobId: string) => {
        const savepoint = await tx.transaction();
        const claimed = await dal.claimScanSlot(jobId, seedData1.project.id, {
          abandonedClaims: [proof],
          tx: savepoint
        });
        await savepoint.rollback();
        return claimed;
      };

      expect(await claim(id, [])).toBeNull();
      expect(await claim(other, [])).toBeNull();
      expect(await claimAndUndo(id)).toBeInstanceOf(Date);
      expect(await claimAndUndo(other)).toBeInstanceOf(Date);

      // How the previous release claims: the status alone, so only the updatedAt trigger shows it.
      await tx(TableName.PkiDiscoveryConfig).where({ id }).update({ lastScanStatus: PkiDiscoveryScanStatus.Pending });
      expect(await claim(id)).toBeNull();
      expect(await claim(other)).toBeNull();
    } finally {
      await tx.rollback();
    }
  });

  test("a scan in another project isn't reported in flight", async () => {
    const tx = await testDb.transaction();
    try {
      await tx(TableName.PkiDiscoveryConfig)
        .where({ projectId: seedData1.project.id })
        .update({ lastScanStatus: PkiDiscoveryScanStatus.Completed });
      const suffix = Date.now().toString(36);
      const [otherProject] = await tx(TableName.Project)
        .insert({
          name: `discovery-in-flight-${suffix}`,
          slug: `discovery-in-flight-${suffix}`,
          orgId: seedData1.organization.id,
          type: ProjectType.CertificateManager
        })
        .returning("id");
      const elsewhere = await seedJob(tx, "in-flight-elsewhere", PkiDiscoveryScanStatus.Running);
      await tx(TableName.PkiDiscoveryConfig)
        .where({ id: elsewhere })
        .update({ projectId: (otherProject as { id: string }).id });

      expect(await inFlightIds(seedData1.project.id, tx)).toEqual([]);
    } finally {
      await tx.rollback();
    }
  });

  // Each claim runs in its own committed transaction, as two Run scan clicks do, so neither can see the other's
  // uncommitted claim without the project lock.
  test.each([
    ["different jobs in one project", null, false],
    ["one job whose scan was lost", PkiDiscoveryScanStatus.Running, true],
    ["one job whose Pending claim was abandoned", PkiDiscoveryScanStatus.Pending, true]
  ])("two claims at once on %s let exactly one scan run", async (_case, lastScanStatus, sameJob) => {
    const isTakeover = lastScanStatus === PkiDiscoveryScanStatus.Pending;
    const queuedAt = hoursAgo(isTakeover ? 1 : 21);
    const suffix = Date.now().toString(36);
    const [project] = await testDb(TableName.Project)
      .insert({
        name: `discovery-claim-race-${suffix}`,
        slug: `discovery-claim-race-${suffix}`,
        orgId: seedData1.organization.id,
        type: ProjectType.CertificateManager
      })
      .returning("id");
    const projectId = (project as { id: string }).id;
    try {
      const jobs = await testDb(TableName.PkiDiscoveryConfig)
        .insert(
          // Only the raced job has a scan: a second Pending claim, not named as abandoned, would rightly refuse both.
          ["race-a", "race-b"].map((name) => ({
            projectId,
            name,
            discoveryType: PkiDiscoveryType.Network,
            targetConfig: JSON.stringify({ domains: ["example.com"], ports: "443" }),
            lastScanStatus: name === "race-a" ? lastScanStatus : null,
            lastScanQueuedAt: name === "race-a" ? queuedAt : null,
            updatedAt: queuedAt
          }))
        )
        .returning("id");
      const [a, b] = (jobs as { id: string }[]).map(({ id }) => id);
      const proof = { discoveryId: a, claimedAt: queuedAt, unchangedSince: new Date(Date.now() - 60_000) };
      const options = isTakeover ? { abandonedClaims: [proof] } : {};

      const claims = await Promise.all([
        dal.claimScanSlot(a, projectId, options),
        dal.claimScanSlot(sameJob ? a : b, projectId, options)
      ]);

      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await inFlightIds(projectId, testDb)).toHaveLength(1);
    } finally {
      await testDb(TableName.PkiDiscoveryConfig).where({ projectId }).delete();
      await testDb(TableName.Project).where({ id: projectId }).delete();
    }
  });
});

describe("a pki discovery run that failed around its start (postgres)", { timeout: 60_000 }, () => {
  const { Failed, Running, Completed } = PkiDiscoveryScanStatus;
  const deps = {
    pkiDiscoveryConfigDAL: dal,
    pkiDiscoveryScanHistoryDAL: pkiDiscoveryScanHistoryDALFactory(testDb as never)
  };
  let projectId: string;
  let discoveryId: string;

  beforeEach(async () => {
    const suffix = randomUUID().slice(0, 8);
    const [project] = await testDb(TableName.Project)
      .insert({
        name: `discovery-exits-${suffix}`,
        slug: `discovery-exits-${suffix}`,
        orgId: seedData1.organization.id,
        type: ProjectType.CertificateManager
      })
      .returning("id");
    projectId = (project as { id: string }).id;
    const [job] = await testDb(TableName.PkiDiscoveryConfig)
      .insert({
        projectId,
        name: "job",
        discoveryType: PkiDiscoveryType.Network,
        targetConfig: JSON.stringify({ domains: ["example.com"], ports: "443" })
      })
      .returning("id");
    discoveryId = (job as { id: string }).id;
  });
  afterEach(async () => {
    await testDb(TableName.PkiDiscoveryConfig).where({ projectId }).delete();
    await testDb(TableName.Project).where({ id: projectId }).delete();
  });

  test("waits for a start whose commit is still under way, then fails that run", async () => {
    const claimedAt = await dal.claimScanSlot(discoveryId, projectId);
    const scanHistoryId = randomUUID();
    const startedAt = new Date();
    const starting = await testDb.transaction();
    await startScanRun(discoveryId, scanHistoryId, startedAt, {
      ...deps,
      pkiDiscoveryConfigDAL: { ...dal, transaction: (run) => run(starting) }
    });
    const { rows } = await starting.raw<{ rows: { pid: number }[] }>("select pg_backend_pid() as pid");

    const failing = failScanRun(discoveryId, { scanHistoryId, claimedAt }, "The reply was lost.", deps);
    // Committed even when nothing blocked: a transaction left open would hold the job's row and hang the cleanup.
    try {
      await waitUntilBlockedBy(rows[0].pid);
    } finally {
      await starting.commit();
    }
    await failing;

    expect(await dal.findById(discoveryId)).toMatchObject({ lastScanStatus: Failed, lastScanJobId: scanHistoryId });
    expect(await deps.pkiDiscoveryScanHistoryDAL.findById(scanHistoryId)).toMatchObject({ status: Failed });
  });

  test.each([
    ["never started", null, Failed],
    ["is running", Running, Failed],
    ["already finished", Completed, Completed]
  ])("a run that %s is not left running", async (_case, reached, expected) => {
    const claimedAt = await dal.claimScanSlot(discoveryId, projectId);
    const scanHistoryId = randomUUID();
    if (reached) await startScanRun(discoveryId, scanHistoryId, new Date(), deps);
    if (reached === Completed) {
      await finishScanRun(
        {
          discoveryId,
          scanHistoryId,
          status: Completed,
          completedAt: new Date(),
          targetsScannedCount: 1,
          certificatesFoundCount: 0,
          installationsFoundCount: 0,
          errorMessage: null
        },
        deps
      );
    }

    await failScanRun(discoveryId, { scanHistoryId, claimedAt }, "It broke.", deps);

    expect((await dal.findById(discoveryId))?.lastScanStatus).toBe(expected);
  });
});
