import { setupIntegration } from "@app/domains/lib/testing/integration";
import { Meter } from "@app/domains/platform/license/ce/module";
import { usageCounter } from "@app/domains/platform/license/ce/testing/usage-counter";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";

import { seedBillableActors } from "../../testing/billable-actor-fixture";

describe("seatUsageCounters", () => {
  const h = setupIntegration();

  const build = () => buildOrganizationsModule(h.db).usageCounters;

  test.each([Meter.Identities, Meter.UserIdentities])(
    "should break %s down into users and owned identities that add up to the count",
    async (meter) => {
      // Setup
      const { rootOrgId } = await seedBillableActors(h.db);
      const counter = usageCounter(build(), meter);

      // Action
      const [counted, breakdown] = await Promise.all([counter.count(rootOrgId), counter.breakdown(rootOrgId)]);

      // Assert
      expect(counted).toBeGreaterThan(0);
      expect(breakdown.total).toBe(counted);
      expect(breakdown.users + breakdown.rows.reduce((sum, row) => sum + row.count, 0)).toBe(counted);
    }
  );

  test.each([Meter.Identities, Meter.UserIdentities])(
    "should break %s down across the whole instance into rows that add up to the instance count",
    async (meter) => {
      // Setup
      await seedBillableActors(h.db);
      const counter = usageCounter(build(), meter);

      // Action
      const [counted, breakdown] = await Promise.all([counter.count(null), counter.breakdown(null)]);

      // Assert
      expect(counted).toBeGreaterThan(0);
      expect(breakdown.total).toBe(counted);
      expect(breakdown.users + breakdown.rows.reduce((sum, row) => sum + row.count, 0)).toBe(counted);
    }
  );
});
