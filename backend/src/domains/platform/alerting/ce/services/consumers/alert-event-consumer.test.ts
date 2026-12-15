import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";
import { z } from "zod";

import { EventResultStatus, TEvent } from "@app/domains/platform/events/ce/module";
import { AlertDispatchOutcome } from "@app/lib/telemetry/metrics";

import { Alert } from "../../models/alert";
import { AlertTriggerType } from "../../models/enums";
import { alert as alertFixture } from "../../testing/alert-fixture";
import { TAlertEventScope, TResourceAlertProvider } from "../dependencies";
import { AlertProviderRegistry } from "../provider-registry/registry";
import { ALERT_EVENT_CONSUMER, AlertEventConsumer } from "./alert-event-consumer";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const ORG_ID = "11111111-1111-1111-1111-111111111111";
const RESOURCE_TYPE = "approval.workflow";
const EVENT_TYPE = "approval.workflow.request_opened";
const ORG_RESOURCE_TYPE = "approval.org";
const ORG_EVENT_TYPE = "approval.org.request_opened";

const makeAlert = (resourceType = RESOURCE_TYPE, eventType = EVENT_TYPE): Alert =>
  alertFixture({
    orgId: ORG_ID,
    channelIds: [randomUUID()],
    resourceType,
    eventType,
    triggerType: AlertTriggerType.Event
  });

const makePayload = (overrides?: Record<string, unknown>) => ({
  orgId: ORG_ID,
  projectId: null,
  resourceType: RESOURCE_TYPE,
  resourceId: "policy-1",
  targetIds: ["req-1"],
  ...overrides
});

const makeEvent = (overrides?: Partial<TEvent>): TEvent => ({
  specversion: "1.0",
  id: "event-1",
  source: "urn:infisical:approval",
  type: EVENT_TYPE,
  time: "2026-11-27T19:13:00.000Z",
  data: makePayload(),
  isFinalAttempt: false,
  ...overrides
});

const eventProvider = (
  resourceType: string,
  events: { key: string; sourceEvent?: { resourceType: string; eventKey: string } }[]
): TResourceAlertProvider => ({
  resourceType,
  events: events.map((event) => ({
    key: event.key,
    triggerType: AlertTriggerType.Event,
    conditionSchema: z.any(),
    sourceEvent: event.sourceEvent
  })),
  findEventTargets: async () => [],
  assertPermission: async () => undefined,
  assertResourceInScope: async () => undefined,
  targetId: () => "",
  buildViewUrl: async () => "",
  buildPayload: () => {
    throw new Error("not used");
  }
});

type TRun = {
  alertId: string;
  eventId: string;
  eventType: string;
  occurredAt: Date;
  targetIds: string[];
  payload: Record<string, unknown>;
};

const buildConsumer = (opts?: {
  alerts?: Alert[];
  results?: AlertDispatchOutcome[];
  eventKeys?: string[];
  findAlerts?: (scope: TAlertEventScope) => Promise<Alert[]>;
  sourced?: boolean;
}) => {
  const eventKeys = opts?.eventKeys ?? [EVENT_TYPE];
  const registry = new AlertProviderRegistry();
  registry.register(
    eventProvider(
      RESOURCE_TYPE,
      eventKeys.map((key) => ({ key }))
    )
  );
  if (opts?.sourced) {
    registry.register(
      eventProvider(ORG_RESOURCE_TYPE, [
        { key: ORG_EVENT_TYPE, sourceEvent: { resourceType: RESOURCE_TYPE, eventKey: EVENT_TYPE } }
      ])
    );
  }

  const runs: TRun[] = [];
  const lookups: TAlertEventScope[] = [];
  const metrics: { resourceType: string; outcome: AlertDispatchOutcome }[] = [];
  const defaultAlerts = opts?.alerts ?? [makeAlert()];
  const results = opts?.results ?? [AlertDispatchOutcome.DeliverySuccess];
  let runIdx = 0;

  const consumer = new AlertEventConsumer(
    registry,
    {
      listEnabledAlertsForEvent: async (scope) => {
        lookups.push(scope);
        return opts?.findAlerts ? opts.findAlerts(scope) : defaultAlerts;
      },
      runAlertForEvent: async (alert, input) => {
        runs.push({ alertId: alert.id, ...input });
        const result = results[Math.min(runIdx, results.length - 1)];
        runIdx += 1;
        return result;
      }
    },
    { recordDispatchOutcome: (input) => metrics.push(input) }
  );

  return { consumer, runs, lookups, metrics };
};

describe("AlertEventConsumer", () => {
  test("is registered under the name the outbox keys delivery state on", () => {
    expect(buildConsumer().consumer.name).toBe(ALERT_EVENT_CONSUMER);
    expect(ALERT_EVENT_CONSUMER).toBe("alert");
  });

  test("subscribes only to event keys a registered provider declares as event-triggered", () => {
    const { consumer } = buildConsumer();

    expect(consumer.subscribesTo(EVENT_TYPE)).toBe(true);
    expect(consumer.subscribesTo("identity.authentication.expiry")).toBe(false);
  });

  test("delivers the event's targets and marks it delivered", async () => {
    const { consumer, runs } = buildConsumer();

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Delivered);
    expect(runs[0].targetIds).toEqual(["req-1"]);
    expect(runs[0].occurredAt).toEqual(new Date("2026-11-27T19:13:00.000Z"));
    // The provider sees everything the emitter wrote, not only the ids the consumer validated.
    expect(runs[0].payload).toEqual(makePayload());
  });

  test("accepts a scope-wide event that carries no resource", async () => {
    const { consumer, runs, lookups } = buildConsumer();

    const [result] = await consumer.handle([makeEvent({ data: makePayload({ resourceId: null }) })]);

    expect(result.status).toBe(EventResultStatus.Delivered);
    expect(runs[0].targetIds).toEqual(["req-1"]);
    expect(lookups[0].resourceId).toBeNull();
  });

  test("also runs the resource-less alerts of every event sourced from this event, each under its own event", async () => {
    const bound = makeAlert();
    const sourced = makeAlert(ORG_RESOURCE_TYPE, ORG_EVENT_TYPE);
    const { consumer, runs, lookups } = buildConsumer({
      sourced: true,
      findAlerts: async (scope) => (scope.resourceType === ORG_RESOURCE_TYPE ? [sourced] : [bound])
    });

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Delivered);
    expect(lookups).toEqual([
      { orgId: ORG_ID, projectId: null, resourceType: RESOURCE_TYPE, resourceId: "policy-1", eventType: EVENT_TYPE },
      { orgId: ORG_ID, projectId: null, resourceType: ORG_RESOURCE_TYPE, resourceId: null, eventType: ORG_EVENT_TYPE }
    ]);
    expect(runs.map((run) => [run.alertId, run.eventType])).toEqual([
      [bound.id, EVENT_TYPE],
      [sourced.id, ORG_EVENT_TYPE]
    ]);
  });

  // The event id is stable across attempts, so it's the only key a retry can use to find what already went out.
  test("hands the dispatcher the event id so a retry can skip channels that already delivered", async () => {
    const { consumer, runs } = buildConsumer();

    await consumer.handle([makeEvent({ id: "550e8400-e29b-41d4-a716-446655440000" })]);

    expect(runs[0].eventId).toBe("550e8400-e29b-41d4-a716-446655440000");
  });

  // The alert was deleted or disabled before the worker ran, so nobody is owed a notification.
  test("marks the event delivered when no alert matches any more", async () => {
    const { consumer, runs, metrics } = buildConsumer({ alerts: [] });

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Delivered);
    expect(runs).toHaveLength(0);
    expect(metrics).toEqual([{ resourceType: RESOURCE_TYPE, outcome: AlertDispatchOutcome.NoMatchingAlert }]);
  });

  test("records each alert's outcome", async () => {
    const { consumer, metrics } = buildConsumer();

    await consumer.handle([makeEvent()]);

    expect(metrics).toEqual([{ resourceType: RESOURCE_TYPE, outcome: AlertDispatchOutcome.DeliverySuccess }]);
  });

  test("retries the event when a channel fails", async () => {
    const { consumer } = buildConsumer({ results: [AlertDispatchOutcome.DeliveryPartial] });

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Retry);
    expect(result.error).toContain(AlertDispatchOutcome.DeliveryPartial);
  });

  test("retries the event when every channel fails", async () => {
    const { consumer } = buildConsumer({ results: [AlertDispatchOutcome.DeliveryFailed] });

    const [result] = await consumer.handle([makeEvent()]);

    expect(result.status).toBe(EventResultStatus.Retry);
    expect(result.error).toContain(AlertDispatchOutcome.DeliveryFailed);
  });

  // Retrying can't fix a payload the consumer can't read, so don't burn every attempt on it first.
  test("fails terminally on an unreadable payload", async () => {
    const { consumer } = buildConsumer();

    const [result] = await consumer.handle([makeEvent({ data: makePayload({ targetIds: [] }) })]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("Unreadable alert event payload");
  });

  test("runs every matching alert in a scope", async () => {
    const first = makeAlert();
    const second = makeAlert();
    const { consumer, runs } = buildConsumer({
      alerts: [first, second],
      results: [AlertDispatchOutcome.DeliverySuccess, AlertDispatchOutcome.DeliverySuccess]
    });

    const [result] = await consumer.handle([makeEvent()]);

    expect(runs.map((run) => run.alertId)).toEqual([first.id, second.id]);
    expect(result.status).toBe(EventResultStatus.Delivered);
  });

  test("still runs the remaining alerts after one fails, then retries the event naming the failed one", async () => {
    const first = makeAlert();
    const second = makeAlert();
    const { consumer, runs } = buildConsumer({
      alerts: [first, second],
      results: [AlertDispatchOutcome.DeliveryFailed, AlertDispatchOutcome.DeliverySuccess]
    });

    const [result] = await consumer.handle([makeEvent()]);

    expect(runs).toHaveLength(2);
    expect(result.status).toBe(EventResultStatus.Retry);
    expect(result.error).toBe(`alert ${first.id}: ${AlertDispatchOutcome.DeliveryFailed}`);
  });

  // Marking a mismatched pair delivered would hide the broken emit site. Failing terminally and naming both is what
  // surfaces it.
  test("fails terminally when no provider declares the event for that resource type", async () => {
    const { consumer, runs, lookups } = buildConsumer();

    const [result] = await consumer.handle([makeEvent({ data: makePayload({ resourceType: "pki.certificate" }) })]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("pki.certificate");
    expect(result.error).toContain("approval.workflow.request_opened");
    expect(runs).toHaveLength(0);
    expect(lookups).toHaveLength(0);
  });

  // Throwing out of handle() retries the whole batch and re-notifies events that already delivered, so one event's
  // failure has to stay its own.
  test("retries only the event whose lookup threw", async () => {
    let calls = 0;
    const { consumer, runs } = buildConsumer({
      eventKeys: [EVENT_TYPE, "approval.workflow.request_closed", "approval.workflow.request_reopened"],
      findAlerts: async () => {
        calls += 1;
        if (calls === 2) throw new Error("connection reset");
        return [makeAlert()];
      }
    });

    const results = await consumer.handle([
      makeEvent({ id: "event-1", type: EVENT_TYPE }),
      makeEvent({ id: "event-2", type: "approval.workflow.request_closed" }),
      makeEvent({ id: "event-3", type: "approval.workflow.request_reopened" })
    ]);

    expect(results.map((result) => result.status)).toEqual([
      EventResultStatus.Delivered,
      EventResultStatus.Retry,
      EventResultStatus.Delivered
    ]);
    expect(results[1].error).toBe("connection reset");
    expect(runs.map((run) => run.eventId)).toEqual(["event-1", "event-3"]);
  });

  test("resolves the matching alerts once per resource and event type within a batch", async () => {
    const { consumer, lookups } = buildConsumer();

    await consumer.handle([
      makeEvent({ id: "event-1", data: makePayload({ targetIds: ["req-1"] }) }),
      makeEvent({ id: "event-2", data: makePayload({ targetIds: ["req-2"] }) }),
      makeEvent({ id: "event-3", data: makePayload({ targetIds: ["req-3"] }) })
    ]);

    expect(lookups).toHaveLength(1);
  });

  // The lookup is filtered by resource, so two resources in one org must not share a result: the second would
  // otherwise be delivered to the first resource's recipients.
  test("does not reuse one resource's alerts for another resource in the same batch", async () => {
    const { consumer, lookups } = buildConsumer();

    await consumer.handle([
      makeEvent({ id: "event-1", data: makePayload({ resourceId: "policy-1", targetIds: ["req-1"] }) }),
      makeEvent({ id: "event-2", data: makePayload({ resourceId: "policy-2", targetIds: ["req-2"] }) }),
      makeEvent({ id: "event-3", data: makePayload({ resourceId: "policy-1", targetIds: ["req-3"] }) })
    ]);

    expect(lookups).toHaveLength(2);
  });

  // Handling events concurrently would fan a whole batch out at once and deliver one resource's events out of order.
  test("handles events serially, in the order given", async () => {
    const { consumer, runs } = buildConsumer();

    const results = await consumer.handle([
      makeEvent({ id: "event-1", data: makePayload({ targetIds: ["req-1"] }) }),
      makeEvent({ id: "event-2", data: makePayload({ targetIds: ["req-2"] }) })
    ]);

    expect(results.map((result) => result.id)).toEqual(["event-1", "event-2"]);
    expect(runs.map((run) => run.targetIds)).toEqual([["req-1"], ["req-2"]]);
  });
});
