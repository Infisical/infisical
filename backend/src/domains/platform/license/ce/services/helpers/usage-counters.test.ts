import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { Meter } from "../../models/meter";
import { zeroProductCounters } from "../../testing/build-license";
import { FakeUsageCounter } from "../../testing/fake-usage-counter";
import { TProductUsageCounters, TUsageCounter } from "../dependencies";
import { LicenseDependents } from "./license-dependents";

// The types refuse every case below at compile time; the casts force one through to check the boot checks.
const register = (usageCounters: TProductUsageCounters) =>
  new LicenseDependents().register({ orgDirectory: new FakeOrganizationsService(), usageCounters });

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

  test("should refuse a product meter with no counter, naming it", () => {
    // Setup
    const { wildcard_certs: _missing, ...rest } = zeroProductCounters();

    // Action
    const act = () => register(rest as TProductUsageCounters);

    // Assert
    expect(act).toThrow("No usage counter was registered for: wildcard_certs");
  });

  test("should refuse a counter registered under another meter's key", () => {
    // Setup
    const usageCounters = {
      ...zeroProductCounters(),
      wildcard_certs: new FakeUsageCounter(Meter.ActiveCerts)
    } as unknown as TProductUsageCounters;

    // Action
    const act = () => register(usageCounters);

    // Assert
    expect(act).toThrow("The usage counter registered as 'wildcard_certs' counts 'active_certs'");
  });

  test("should refuse a counter for a meter recorded as events", () => {
    // Setup
    const events = { meter: Meter.AgentVaultBrokeredRequests, count: async () => 0, breakdown: async () => null };
    const usageCounters = {
      ...zeroProductCounters(),
      agent_vault_brokered_requests: events
    } as unknown as TProductUsageCounters;

    // Action
    const act = () => register(usageCounters);

    // Assert
    expect(act).toThrow("'agent_vault_brokered_requests' is recorded as events");
  });

  test("should refuse a counter that can't break its count down", () => {
    // Setup
    const noBreakdown = { meter: Meter.SecretIdentities, count: async () => 0 } as unknown as TUsageCounter;
    const usageCounters = { ...zeroProductCounters(), secret_identities: noBreakdown } as TProductUsageCounters;

    // Action
    const act = () => register(usageCounters);

    // Assert
    expect(act).toThrow("The usage counter for 'secret_identities' has no breakdown");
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
