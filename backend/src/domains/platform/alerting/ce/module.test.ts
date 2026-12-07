import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { AlertTriggerType } from "./models/enums";
import { alert as alertRecord, alertChannel } from "./testing/alert-fixture";
import { SCHEDULED_EVENT, OPENED_EVENT, testAlertProvider } from "./testing/alert-services-fixture";
import { buildAlerting } from "./testing/build-alerting";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const seedScheduledAlert = async (
  world: ReturnType<typeof buildAlerting>,
  resourceType: string,
  { projectId = randomUUID(), enabled = true }: { projectId?: string; enabled?: boolean } = {}
) => {
  const orgId = randomUUID();
  const channel = alertChannel({ orgId, projectId });
  const created = alertRecord({
    orgId,
    projectId,
    resourceType,
    eventType: SCHEDULED_EVENT,
    triggerType: AlertTriggerType.Scheduled,
    channelIds: [channel.id],
    enabled
  });
  await world.memory.alertStore.create(created);
  await world.memory.alertChannelStore.create(channel, created.id);
  return created;
};

describe("AlertingModule", () => {
  test("start() registers the daily cron and the dispatch worker under their frozen names", () => {
    const world = buildAlerting();
    world.module.start();

    expect(world.crons).toEqual([
      expect.objectContaining({ name: "daily-alert-processing", pattern: "0 0 * * *", enabled: true })
    ]);
    expect([...world.queue.handlers.keys()]).toEqual(["alert-dispatch"]);
  });

  test("the cron runs every five minutes in development and is off on a secondary instance", () => {
    const world = buildAlerting({ config: { isDevelopmentMode: true, isSecondaryInstance: true } });
    world.module.start();

    expect(world.crons[0]).toEqual(expect.objectContaining({ pattern: "*/5 * * * *", enabled: false }));
  });

  test("start() seals the registry and runs once", () => {
    const world = buildAlerting();
    world.module.registerProvider(testAlertProvider("test.before-start").provider);
    world.module.start();

    expect(() => world.module.registerProvider(testAlertProvider("test.after-start").provider)).toThrow(
      "registered after the registry was sealed"
    );
    expect(() => world.module.start()).toThrow("Alerting was already started");
  });

  test("the outbox consumers keep their names and subscribe to the registered events", () => {
    const world = buildAlerting();
    world.module.registerProvider(testAlertProvider("test.consumer").provider);
    world.module.start();

    expect(world.module.alertEventConsumer.name).toBe("alert");
    expect(world.module.alertMessageResolutionConsumer.name).toBe("alert-message-resolution");
    expect(world.module.alertEventConsumer.subscribesTo(OPENED_EVENT)).toBe(true);
    expect(world.module.alertEventConsumer.subscribesTo(SCHEDULED_EVENT)).toBe(false);
  });

  test("the daily cron queues each enabled scheduled alert once, keyed by its id", async () => {
    const resourceType = `test.${randomUUID()}`;
    const world = buildAlerting();
    world.module.registerProvider(testAlertProvider(resourceType).provider);
    const enabled = await seedScheduledAlert(world, resourceType);
    await seedScheduledAlert(world, resourceType, { enabled: false });
    world.module.start();

    await world.crons[0].handler();

    expect(
      world.queue.jobs.map((job) => ({
        queue: job.queue,
        alertId: (job.data as { alertId: string }).alertId,
        jobId: job.opts?.jobId
      }))
    ).toEqual([{ queue: "alert-dispatch", alertId: enabled.id, jobId: `alert-dispatch-${enabled.id}` }]);
  });

  test("the daily cron skips alerts whose project is pending deletion", async () => {
    const resourceType = `test.${randomUUID()}`;
    const world = buildAlerting();
    world.module.registerProvider(testAlertProvider(resourceType).provider);
    const projectId = randomUUID();
    await seedScheduledAlert(world, resourceType, { projectId });
    world.pendingDeletionProjectIds.add(projectId);
    world.module.start();

    await world.crons[0].handler();

    expect(world.queue.jobs).toEqual([]);
  });

  test("the dispatch worker drops a job whose alert is gone", async () => {
    const world = buildAlerting();
    world.module.start();
    await world.queue.queue("alert-dispatch" as never, "alert-dispatch-job", { alertId: randomUUID() });

    await expect(world.queue.drain()).resolves.toBeUndefined();
  });
});
