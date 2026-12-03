import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { Meter } from "../../models/meter";
import { zeroProductCounters } from "../../testing/build-license";
import { LicenseDependents } from "./license-dependents";

describe("LicenseDependents.register", () => {
  test("should serve the seat counters and every product counter by its meter", () => {
    // Setup
    const dependents = new LicenseDependents();
    const usageCounters = zeroProductCounters();

    // Action
    dependents.register({ orgDirectory: new FakeOrganizationsService(), usageCounters });

    // Assert
    expect(dependents.isRegistered()).toBe(true);
    expect(dependents.counters.get(Meter.ActiveCerts)).toBe(usageCounters.active_certs);
    expect(
      dependents.counters
        .all()
        .map((counter) => counter.meter.key)
        .sort()
    ).toEqual(
      Meter.all()
        .filter((meter) => meter.source === "count")
        .map((meter) => meter.key)
        .sort()
    );
  });

  test("should refuse a second registration", () => {
    // Setup
    const dependents = new LicenseDependents();
    dependents.register({ orgDirectory: new FakeOrganizationsService(), usageCounters: zeroProductCounters() });

    // Action
    const act = () =>
      dependents.register({ orgDirectory: new FakeOrganizationsService(), usageCounters: zeroProductCounters() });

    // Assert
    expect(act).toThrow("License's dependents were already registered");
  });

  test("should refuse to read the org directory or the counters before registration", async () => {
    // Setup
    const dependents = new LicenseDependents();

    // Action
    const readDirectory = dependents.orgDirectory.findRootOrgId("org");
    const readCounters = () => dependents.counters.all();

    // Assert
    await expect(readDirectory).rejects.toThrow("License's dependents were never registered");
    expect(readCounters).toThrow("License's dependents were never registered");
  });
});
