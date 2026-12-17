import type { TDomainCron } from "@app/domains/lib/jobs";
import { logger } from "@app/lib/logger";

import { registerHealthAlertCron } from "./health-alert-cron";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const capture = (isSecondaryInstance: boolean) => {
  const registered: Parameters<TDomainCron["register"]>[0][] = [];
  const cron: TDomainCron = {
    register: (job) => {
      registered.push(job);
    }
  } as TDomainCron;
  const runHealthChecks = vi.fn(async () => undefined);
  registerHealthAlertCron(cron, isSecondaryInstance, {
    runHealthChecks,
    notifyOfflineGateways: vi.fn(async () => undefined),
    notifyStaleRelays: vi.fn(async () => undefined)
  });
  return { registered, runHealthChecks };
};

describe("registerHealthAlertCron", () => {
  test("should register the frozen health-alert cron every five minutes", () => {
    // Setup
    // Action
    const { registered } = capture(false);

    // Assert
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({
      name: "health-alert",
      pattern: "*/5 * * * *",
      runHashTtlS: 60 * 60,
      enabled: true
    });
  });

  test("should disable the cron on a secondary instance", () => {
    // Setup
    // Action
    const { registered } = capture(true);

    // Assert
    expect(registered[0].enabled).toBe(false);
  });

  test("should log the start and run the health checks", async () => {
    // Setup
    const { registered, runHealthChecks } = capture(false);

    // Action
    await registered[0].handler();

    // Assert
    expect(logger.info).toHaveBeenCalledWith("cron[health-alert]: health check task started");
    expect(runHealthChecks).toHaveBeenCalledTimes(1);
  });
});
