import { Knex } from "knex";
import { describe, expect, test } from "vitest";

import { TableName } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";
import { pkiDiscoveryConfigDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-config-dal";
import { PkiDiscoveryType } from "@app/ee/services/pki-discovery/pki-discovery-types";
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
