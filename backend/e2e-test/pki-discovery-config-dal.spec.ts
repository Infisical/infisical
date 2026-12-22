import { Knex } from "knex";
import { describe, expect, test } from "vitest";

import { ProjectType, TableName, TPkiDiscoveryConfigsInsert } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";
import { pkiDiscoveryConfigDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-config-dal";
import { PkiDiscoveryScanStatus, PkiDiscoveryType } from "@app/ee/services/pki-discovery/pki-discovery-types";
import { daysToMillisecond } from "@app/lib/dates";

declare const testDb: Knex;

const dal = pkiDiscoveryConfigDALFactory(testDb as never);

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
            scanIntervalDays,
            lastScannedAt
          })
          .returning("id");
        return (row as { id: string }).id;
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
      expect(await dal.findInFlightScanIds(seedData1.project.id, tx)).toEqual(claimable ? [] : [id]);

      const claimed = await dal.claimScanSlot(id, seedData1.project.id, tx);

      expect(Boolean(claimed)).toBe(claimable);
      expect((await dal.findById(id, tx))?.lastScanStatus).toBe(
        claimable ? PkiDiscoveryScanStatus.Pending : lastScanStatus
      );
      // The claim restarts the age, so a job claimed over a lost scan counts as in flight again.
      expect(await dal.findInFlightScanIds(seedData1.project.id, tx)).toEqual([id]);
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

        const inFlight = await dal.findInFlightScanIds(seedData1.project.id, tx);
        const claimed = await dal.claimScanSlot(job, seedData1.project.id, tx);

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

      expect(await dal.findInFlightScanIds(seedData1.project.id, tx)).toEqual(inFlight ? [id] : []);
      expect(Boolean(await dal.claimScanSlot(id, seedData1.project.id, tx))).toBe(!inFlight);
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

      expect(await dal.findInFlightScanIds(seedData1.project.id, tx)).toEqual([]);
    } finally {
      await tx.rollback();
    }
  });

  // Each claim runs in its own committed transaction, as two Run scan clicks do, so neither can see the other's
  // uncommitted claim without the project lock.
  test.each([
    ["different jobs in one project", null, false],
    ["one job whose scan was lost", PkiDiscoveryScanStatus.Running, true]
  ])("two claims at once on %s let exactly one scan run", async (_case, lastScanStatus, sameJob) => {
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
          ["race-a", "race-b"].map((name) => ({
            projectId,
            name,
            discoveryType: PkiDiscoveryType.Network,
            targetConfig: JSON.stringify({ domains: ["example.com"], ports: "443" }),
            lastScanStatus,
            lastScanQueuedAt: hoursAgo(21)
          }))
        )
        .returning("id");
      const [a, b] = (jobs as { id: string }[]).map(({ id }) => id);

      const claims = await Promise.all([
        dal.claimScanSlot(a, projectId),
        dal.claimScanSlot(sameJob ? a : b, projectId)
      ]);

      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await dal.findInFlightScanIds(projectId, testDb)).toHaveLength(1);
    } finally {
      await testDb(TableName.PkiDiscoveryConfig).where({ projectId }).delete();
      await testDb(TableName.Project).where({ id: projectId }).delete();
    }
  });
});
