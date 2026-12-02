import { Meter } from "../../models/meter";
import { SeatUsage } from "../../models/seat-usage";
import { TLicenseOrgDirectory, TUsageCounter, TUsageCounterRegistry } from "../dependencies";

// Every count meter's counter, checked complete when License's dependents are registered. The types already refuse
// a missing, duplicate or misplaced counter; these checks catch one forced through a cast.
export class CounterRegistry implements TUsageCounterRegistry {
  private constructor(private readonly byKey: ReadonlyMap<string, TUsageCounter>) {}

  static complete(counters: TUsageCounter[]): CounterRegistry {
    const byKey = new Map<string, TUsageCounter>();
    counters.forEach((counter) => {
      const meter = Meter.fromKey(counter.meter.key);
      if (!meter || meter !== counter.meter) {
        throw new Error(`The usage counter for '${counter.meter.key}' doesn't count a catalog meter`);
      }
      if ((meter.source as string) !== "count") {
        throw new Error(`'${meter.key}' is recorded as events, so it can't have a usage counter`);
      }
      // Billing explains every billed count, so a counter without a breakdown would bill something it can't show.
      if (typeof counter.breakdown !== "function") {
        throw new Error(`The usage counter for '${meter.key}' has no breakdown`);
      }
      if (byKey.has(meter.key)) throw new Error(`Two usage counters were registered for '${meter.key}'`);
      byKey.set(meter.key, counter);
    });
    const missing = Meter.all()
      .filter((meter) => meter.source === "count" && !byKey.has(meter.key))
      .map((meter) => meter.key);
    if (missing.length) throw new Error(`No usage counter was registered for: ${missing.join(", ")}`);
    return new CounterRegistry(byKey);
  }

  get(meter: Meter) {
    return this.byKey.get(meter.key);
  }

  all() {
    return [...this.byKey.values()];
  }
}

// The two seat meters, counted from the org directory with SeatUsage's rule, so the billed seat count and
// getSeatUsage come from one place. The directory moves to User Accounts and Machine Identities when they own
// users and identities.
export const seatUsageCounters = (
  orgDirectory: TLicenseOrgDirectory
): [TUsageCounter<"identities">, TUsageCounter<"user_identities">] => [
  {
    meter: Meter.Identities,
    count: async (orgId) =>
      SeatUsage.fromBillableActors(await orgDirectory.countBillableOrgActors(orgId)).identitiesUsed,
    breakdown: async (orgId) => {
      const [actors, rows] = await Promise.all([
        orgDirectory.countBillableOrgActors(orgId),
        orgDirectory.getBillableIdentityOwnershipBreakdown(orgId)
      ]);
      const seats = SeatUsage.fromBillableActors(actors);
      return { total: seats.identitiesUsed, users: seats.membersUsed, rows };
    }
  },
  {
    meter: Meter.UserIdentities,
    count: async (orgId) => SeatUsage.fromBillableActors(await orgDirectory.countBillableOrgActors(orgId)).membersUsed,
    breakdown: async (orgId) => {
      const { membersUsed } = SeatUsage.fromBillableActors(await orgDirectory.countBillableOrgActors(orgId));
      return { total: membersUsed, users: membersUsed, rows: [] };
    }
  }
];
