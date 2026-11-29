import { Meter } from "../../models/meter";
import { FakeUsageCounter } from "../../testing/fake-usage-counter";
import { TUsageCounter, TUsageCounters } from "../dependencies";
import { CounterRegistry } from "./usage-counters";

const asCounters = (counters: Record<string, TUsageCounter>) => counters as unknown as TUsageCounters;

describe("CounterRegistry.register", () => {
  test("should refuse a counter that can't break its count down", () => {
    // Setup
    const counter = { meter: Meter.SecretIdentities, count: async () => 0 } as unknown as TUsageCounter;

    // Action
    const register = () => new CounterRegistry().register(asCounters({ secret_identities: counter }));

    // Assert
    expect(register).toThrow("The usage counter for 'secret_identities' has no breakdown");
  });

  test("should refuse a counter for a meter recorded as events", () => {
    // Setup
    const counter = new FakeUsageCounter(Meter.AgentVaultBrokeredRequests);

    // Action
    const register = () => new CounterRegistry().register(asCounters({ agent_vault_brokered_requests: counter }));

    // Assert
    expect(register).toThrow("'agent_vault_brokered_requests' is recorded as events");
  });

  test("should refuse a counter registered under another meter's key", () => {
    // Setup
    const counter = new FakeUsageCounter(Meter.ActiveCerts);

    // Action
    const register = () => new CounterRegistry().register(asCounters({ wildcard_certs: counter }));

    // Assert
    expect(register).toThrow("The usage counter registered as 'wildcard_certs' counts 'active_certs'");
  });

  test("should refuse a second registration", () => {
    // Setup
    const registry = new CounterRegistry();
    registry.register(asCounters({ active_certs: new FakeUsageCounter(Meter.ActiveCerts) }));

    // Action
    const register = () => registry.register(asCounters({ internal_cas: new FakeUsageCounter(Meter.InternalCas) }));

    // Assert
    expect(register).toThrow("Usage counters were already registered");
    expect(registry.get(Meter.InternalCas)).toBeUndefined();
  });

  test("should serve each registered counter by its meter", () => {
    // Setup
    const registry = new CounterRegistry();
    const counter = new FakeUsageCounter(Meter.ActiveCerts);

    // Action
    registry.register(asCounters({ active_certs: counter }));

    // Assert
    expect(registry.get(Meter.ActiveCerts)).toBe(counter);
    expect(registry.isRegistered()).toBe(true);
  });
});
