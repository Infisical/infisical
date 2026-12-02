import { Meter } from "../../models/meter";
import { TLicenseDependents, TLicenseOrgDirectory, TUsageCounterRegistry } from "../dependencies";
import { CounterRegistry, seatUsageCounters } from "./usage-counters";

const NEVER_REGISTERED =
  "License's dependents were never registered. Call license.register in createDomains before license.start.";

// What License needs from the domains built after it, filled once from createDomains (LicenseModule.register).
// The services hold the two views below from construction and read through them only when a request or job runs,
// which is always after register.
export class LicenseDependents {
  private registered: { orgDirectory: TLicenseOrgDirectory; counters: CounterRegistry } | null = null;

  register({ orgDirectory, usageCounters }: TLicenseDependents): void {
    if (this.registered) throw new Error("License's dependents were already registered");
    const products = Object.entries(usageCounters).map(([key, counter]) => {
      if (counter.meter.key !== key) {
        throw new Error(`The usage counter registered as '${key}' counts '${counter.meter.key}'`);
      }
      return counter;
    });
    const counters = CounterRegistry.complete([...seatUsageCounters(orgDirectory), ...products]);
    this.registered = { orgDirectory, counters };
  }

  isRegistered(): boolean {
    return this.registered !== null;
  }

  readonly orgDirectory: TLicenseOrgDirectory = {
    findRootOrgId: async (orgId) => this.require().orgDirectory.findRootOrgId(orgId),
    resolveRootOrgId: async (orgId) => this.require().orgDirectory.resolveRootOrgId(orgId),
    countBillableOrgActors: async (orgId) => this.require().orgDirectory.countBillableOrgActors(orgId),
    getBillableIdentityOwnershipBreakdown: async (orgId) =>
      this.require().orgDirectory.getBillableIdentityOwnershipBreakdown(orgId)
  };

  readonly counters: TUsageCounterRegistry = {
    get: (meter: Meter) => this.require().counters.get(meter),
    all: () => this.require().counters.all()
  };

  private require() {
    if (!this.registered) throw new Error(NEVER_REGISTERED);
    return this.registered;
  }
}
