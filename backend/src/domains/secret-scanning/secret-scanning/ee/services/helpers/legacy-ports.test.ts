import type { TSecretScanningLegacyPorts } from "../dependencies";
import { LegacyPorts } from "./legacy-ports";

const ports = {} as TSecretScanningLegacyPorts;

describe("LegacyPorts", () => {
  test("should return the ports once they are registered", () => {
    // Setup
    const legacyPorts = new LegacyPorts();

    // Action
    legacyPorts.register(ports);

    // Assert
    expect(legacyPorts.get()).toBe(ports);
    expect(() => legacyPorts.assertRegistered()).not.toThrow();
  });

  test("should fail when they are missing or registered twice", () => {
    // Setup
    const legacyPorts = new LegacyPorts();

    // Assert
    expect(() => legacyPorts.assertRegistered()).toThrow("registerLegacyPorts has not been called");
    legacyPorts.register(ports);
    expect(() => legacyPorts.register(ports)).toThrow("already registered");
  });
});
