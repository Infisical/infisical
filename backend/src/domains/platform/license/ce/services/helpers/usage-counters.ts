import { Meter } from "../../models/meter";
import { TUsageCounter, TUsageCounters } from "../dependencies";

// Filled once, from domains.ts, after the domains that own the counted data are built (LicenseModule.registerUsageCounters).
export class CounterRegistry {
  private readonly byKey = new Map<string, TUsageCounter>();

  private registered = false;

  register(counters: Partial<TUsageCounters>): void {
    if (this.registered) throw new Error("Usage counters were already registered");
    Object.entries(counters).forEach(([key, counter]) => {
      if (!counter) return;
      if (counter.meter.key !== key) {
        throw new Error(`The usage counter registered as '${key}' counts '${counter.meter.key}'`);
      }
      if (counter.meter.source !== "count") {
        throw new Error(`'${counter.meter.key}' is recorded as events, so it can't have a usage counter`);
      }
      // Billing explains every billed count, so a counter without a breakdown would bill something it can't show.
      if (typeof counter.breakdown !== "function") {
        throw new Error(`The usage counter for '${counter.meter.key}' has no breakdown`);
      }
      this.byKey.set(counter.meter.key, counter);
    });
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
}
