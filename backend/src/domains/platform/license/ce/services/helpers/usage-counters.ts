import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";

import { Meter } from "../../models/meter";
import { TProductUsageCounter, TProductUsageCounters, TUsageCounter } from "../dependencies";

export class CounterRegistry {
  private readonly byKey = new Map<string, TUsageCounter>();

  private registered = false;

  constructor(counters: TUsageCounter[]) {
    counters.forEach((counter) => this.add(counter));
  }

  // Once, after the products are built. The type makes a missing counter a compile error; the checks here catch what
  // a cast lets through.
  register(counters: TProductUsageCounters) {
    if (this.registered) {
      throw new Error("Usage counters were already registered. Register every product's counters in one call.");
    }
    Object.entries(counters as Record<string, TProductUsageCounter>).forEach(([key, counter]) => {
      const meter = Meter.fromKey(key);
      if (!meter) throw new Error(`No meter is defined for usage counter '${key}'`);
      this.add({ meter, count: counter.count, breakdown: counter.breakdown });
    });
    const missing = Meter.all().filter((meter) => meter.source === "count" && !this.byKey.has(meter.key));
    if (missing.length > 0) {
      throw new Error(`No usage counter was registered for ${missing.map((meter) => `'${meter.key}'`).join(", ")}`);
    }
    this.registered = true;
  }

  isRegistered() {
    return this.registered;
  }

  get(meter: Meter) {
    return this.byKey.get(meter.key);
  }

  all() {
    return [...this.byKey.values()];
  }

  private add(counter: TUsageCounter) {
    if (counter.meter.source !== "count") {
      throw new Error(`'${counter.meter.key}' is recorded as events, so it can't have a usage counter`);
    }
    // Billing explains every billed count, so a counter without a breakdown would bill something it can't show.
    if (typeof counter.breakdown !== "function") {
      throw new Error(`The usage counter for '${counter.meter.key}' has no breakdown`);
    }
    if (this.byKey.has(counter.meter.key)) {
      throw new Error(`Two usage counters were given for '${counter.meter.key}'`);
    }
    this.byKey.set(counter.meter.key, counter);
  }
}

// The counter a product built for `meter`, in the shape registerUsageCounters takes.
export const productUsageCounter = (counters: TUsageCounter[], meter: Meter): TProductUsageCounter => {
  const counter = counters.find((c) => c.meter === meter);
  if (!counter) throw new Error(`No usage counter was built for '${meter.key}'`);
  return { count: (orgId) => counter.count(orgId), breakdown: (orgId) => counter.breakdown(orgId) };
};

// The two seat meters, which License builds itself; every other counter comes from the product domain that owns it.
// Counted the same way as getSeatUsage.
export const seatUsageCounters = (organizationsService: TOrganizationsService): TUsageCounter[] => [
  {
    meter: Meter.Identities,
    count: async (orgId) => {
      const { users, identities } = await organizationsService.countBillableOrgActors(orgId);
      return users + identities;
    },
    breakdown: async (orgId) => {
      const [{ users, identities }, rows] = await Promise.all([
        organizationsService.countBillableOrgActors(orgId),
        organizationsService.getBillableIdentityOwnershipBreakdown(orgId)
      ]);
      return { total: users + identities, users, rows };
    }
  },
  {
    meter: Meter.UserIdentities,
    count: async (orgId) => (await organizationsService.countBillableOrgActors(orgId)).users,
    breakdown: async (orgId) => {
      const { users } = await organizationsService.countBillableOrgActors(orgId);
      return { total: users, users, rows: [] };
    }
  }
];
