import { Knex } from "knex";
import { describe, expect, test } from "vitest";

import { ProjectType, TableName } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";
import { pkiDiscoveryConfigDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-config-dal";
import { PkiDiscoveryScanStatus, PkiDiscoveryType } from "@app/ee/services/pki-discovery/pki-discovery-types";
import { daysToMillisecond } from "@app/lib/dates";

declare const testDb: Knex;

const dal = pkiDiscoveryConfigDALFactory(testDb as never);

const DAY_MS = daysToMillisecond(1);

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
    [null, true],
    [PkiDiscoveryScanStatus.Completed, true],
    [PkiDiscoveryScanStatus.Failed, true],
    [PkiDiscoveryScanStatus.Pending, false],
    [PkiDiscoveryScanStatus.Running, false]
  ])("a job whose own scan is %s can be claimed: %s", async (lastScanStatus, claimable) => {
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
          lastScanStatus
        })
        .returning("id");
      const { id } = row as { id: string };

      const claimed = await dal.claimScanSlot(id, seedData1.project.id, tx);

      expect(Boolean(claimed)).toBe(claimable);
      expect((await dal.findById(id, tx))?.lastScanStatus).toBe(
        claimable ? PkiDiscoveryScanStatus.Pending : lastScanStatus
      );
    } finally {
      await tx.rollback();
    }
  });

  const seedJob = async (tx: Knex, name: string, lastScanStatus: string | null) => {
    const [row] = await tx(TableName.PkiDiscoveryConfig)
      .insert({
        projectId: seedData1.project.id,
        name,
        discoveryType: PkiDiscoveryType.Network,
        targetConfig: JSON.stringify({ domains: ["example.com"], ports: "443" }),
        lastScanStatus
      })
      .returning("id");
    return (row as { id: string }).id;
  };

  test("releasing a claim restores the earlier status only while the job is still pending", async () => {
    const tx = await testDb.transaction();
    try {
      const pending = await seedJob(tx, "release-pending", PkiDiscoveryScanStatus.Pending);
      const running = await seedJob(tx, "release-running", PkiDiscoveryScanStatus.Running);

      await dal.releaseScanClaim(pending, PkiDiscoveryScanStatus.Failed, tx);
      await dal.releaseScanClaim(running, PkiDiscoveryScanStatus.Failed, tx);

      expect((await dal.findById(pending, tx))?.lastScanStatus).toBe(PkiDiscoveryScanStatus.Failed);
      expect((await dal.findById(running, tx))?.lastScanStatus).toBe(PkiDiscoveryScanStatus.Running);
    } finally {
      await tx.rollback();
    }
  });

  test.each([
    [null, false],
    [PkiDiscoveryScanStatus.Completed, false],
    [PkiDiscoveryScanStatus.Failed, false],
    [PkiDiscoveryScanStatus.Pending, true],
    [PkiDiscoveryScanStatus.Running, true]
  ])(
    "another job whose scan is %s is reported in flight exactly when it refuses the claim: %s",
    async (otherStatus, refused) => {
      const tx = await testDb.transaction();
      try {
        await tx(TableName.PkiDiscoveryConfig)
          .where({ projectId: seedData1.project.id })
          .update({ lastScanStatus: PkiDiscoveryScanStatus.Completed });
        const job = await seedJob(tx, "flag-job", null);
        const other = await seedJob(tx, "flag-other", otherStatus);

        const states = await dal.findScanStates(seedData1.project.id, [job], tx);
        const claimed = await dal.claimScanSlot(job, seedData1.project.id, tx);

        expect(states.map(({ id }) => id).sort()).toEqual((refused ? [job, other] : [job]).sort());
        expect(Boolean(claimed)).toBe(!refused);
      } finally {
        await tx.rollback();
      }
    }
  );

  test("scan states cover the requested jobs with every scan field, and no job of another project", async () => {
    const tx = await testDb.transaction();
    try {
      await tx(TableName.PkiDiscoveryConfig)
        .where({ projectId: seedData1.project.id })
        .update({ lastScanStatus: PkiDiscoveryScanStatus.Completed });
      const suffix = Date.now().toString(36);
      const [otherProject] = await tx(TableName.Project)
        .insert({
          name: `discovery-scan-states-${suffix}`,
          slug: `discovery-scan-states-${suffix}`,
          orgId: seedData1.organization.id,
          type: ProjectType.CertificateManager
        })
        .returning("id");
      const finished = await seedJob(tx, "states-finished", PkiDiscoveryScanStatus.Completed);
      await seedJob(tx, "states-not-requested", PkiDiscoveryScanStatus.Failed);
      const elsewhere = await seedJob(tx, "states-elsewhere", PkiDiscoveryScanStatus.Running);
      await tx(TableName.PkiDiscoveryConfig)
        .where({ id: elsewhere })
        .update({ projectId: (otherProject as { id: string }).id });
      const scanFields = {
        lastScanJobId: "scan-1",
        lastScanMessage: "One host was unreachable.",
        lastScannedAt: new Date("2026-12-21T09:00:00Z")
      };
      await tx(TableName.PkiDiscoveryConfig).where({ id: finished }).update(scanFields);

      const states = await dal.findScanStates(seedData1.project.id, [finished], tx);

      expect(states).toEqual([{ id: finished, lastScanStatus: PkiDiscoveryScanStatus.Completed, ...scanFields }]);
    } finally {
      await tx.rollback();
    }
  });

  // Each claim runs in its own committed transaction, as two Run scan clicks do, so neither can see the other's
  // uncommitted claim without the project lock.
  test("two claims at once on different jobs in one project let exactly one scan run", async () => {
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
            targetConfig: JSON.stringify({ domains: ["example.com"], ports: "443" })
          }))
        )
        .returning("id");
      const [a, b] = (jobs as { id: string }[]).map(({ id }) => id);

      const claims = await Promise.all([dal.claimScanSlot(a, projectId), dal.claimScanSlot(b, projectId)]);

      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await dal.findScanStates(projectId, [], testDb)).toHaveLength(1);
    } finally {
      await testDb(TableName.PkiDiscoveryConfig).where({ projectId }).delete();
      await testDb(TableName.Project).where({ id: projectId }).delete();
    }
  });
});
