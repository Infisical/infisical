import { afterEach, describe, expect, test, vi } from "vitest";

import { buildTelemetryCore } from "./testing/build-telemetry-core";
import { FakeProductAnalyticsClientFactory } from "./testing/fake-product-analytics-client-factory";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

describe("TelemetryCoreModule.start", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test.each([
    { isTelemetryEnabled: true, isProductionMode: true, registered: ["telemetry-aggregated-events"] },
    { isTelemetryEnabled: false, isProductionMode: true, registered: [] },
    { isTelemetryEnabled: true, isProductionMode: false, registered: [] }
  ])(
    "should register $registered with telemetry $isTelemetryEnabled and production $isProductionMode",
    ({ isTelemetryEnabled, isProductionMode, registered }) => {
      // Setup
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const { module, crons } = buildTelemetryCore({ config: { isTelemetryEnabled, isProductionMode } });

      // Action
      module.start();

      // Assert
      expect(crons.map(({ name }) => name)).toEqual(registered);
    }
  );

  test.each([
    { case: "on time, seven minutes", startedAt: "00:01:00", deadlineAt: "00:08:00" },
    { case: "late, until just before the next fire", startedAt: "00:06:00", deadlineAt: "00:09:45" }
  ])("should give a run that starts $case", async ({ startedAt, deadlineAt }) => {
    // Setup
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`2026-01-01T${startedAt}.000Z`));
    const { module, crons } = buildTelemetryCore();
    const publish = vi.spyOn(module.eventAggregationService, "publishBufferedEvents").mockResolvedValue(undefined);
    module.start();

    // Action
    await (crons[0].handler as () => Promise<void>)();

    // Assert
    expect(publish).toHaveBeenCalledWith({ deadlineAt: Date.parse(`2026-01-01T${deadlineAt}.000Z`) });
  });
});

describe("TelemetryCoreModule.stop", () => {
  test("should send what the shared client still holds", async () => {
    // Setup
    const clients = new FakeProductAnalyticsClientFactory();
    const { module } = buildTelemetryCore({ clientFactory: clients });

    // Action
    await module.stop();

    // Assert
    expect(clients.shared.isShutDown).toBe(true);
  });
});
