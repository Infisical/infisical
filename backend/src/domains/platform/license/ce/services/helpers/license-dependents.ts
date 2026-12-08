import { Meter } from "../../models/meter";
import { TLicenseDependents, TLicenseOrgDirectory, TUsageCounter, TUsageCounterRegistry } from "../dependencies";
import { seatUsageCounters } from "./usage-counters";

const NEVER_REGISTERED =
  "License's dependents were never registered. Call license.register in createDomains before license.start.";

// Filled once by LicenseModule.register. Services only read it when a request or job runs, which is after register.
export class LicenseDependents {
  private registered: { orgDirectory: TLicenseOrgDirectory; countersByKey: ReadonlyMap<string, TUsageCounter> } | null =
    null;

  register({ orgDirectory, usageCounters }: TLicenseDependents): void {
    if (this.registered) throw new Error("License's dependents were already registered");
    // TProductUsageCounters is what refuses a missing, duplicate or misplaced counter: nothing is rechecked here.
    const countersByKey = new Map(
      [...seatUsageCounters(orgDirectory), ...Object.values(usageCounters)].map((counter) => [
        counter.meter.key,
        counter
      ])
    );
    this.registered = { orgDirectory, countersByKey };
  }

  assertRegistered(): void {
    this.require();
  }

  readonly orgDirectory: TLicenseOrgDirectory = {
    findRootOrgId: async (orgId) => this.require().orgDirectory.findRootOrgId(orgId),
    resolveRootOrgId: async (orgId) => this.require().orgDirectory.resolveRootOrgId(orgId),
    countBillableOrgActors: async (orgId) => this.require().orgDirectory.countBillableOrgActors(orgId),
    getBillableIdentityOwnershipBreakdown: async (orgId) =>
      this.require().orgDirectory.getBillableIdentityOwnershipBreakdown(orgId)
  };

  readonly counters: TUsageCounterRegistry = {
    get: (meter: Meter) => this.require().countersByKey.get(meter.key),
    all: () => [...this.require().countersByKey.values()]
  };

  private require() {
    if (!this.registered) throw new Error(NEVER_REGISTERED);
    return this.registered;
  }
}
