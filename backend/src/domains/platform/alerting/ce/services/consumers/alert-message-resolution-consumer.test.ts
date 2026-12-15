import { describe, expect, test } from "vitest";

import { EventResultStatus, TEvent } from "@app/domains/platform/events/ce/module";

import { AlertMessageUpdateFailedEventV1 } from "../helpers/alert-events";
import { AlertProviderRegistry } from "../provider-registry/registry";
import { ALERT_MESSAGE_RESOLUTION_CONSUMER, AlertMessageResolutionConsumer } from "./alert-message-resolution-consumer";

const ORG_ID = "6f1f6f9e-4a4b-4a4b-8a8a-1f1f1f1f1f1f";
const OTHER_ORG_ID = "7a2a7a0e-5b5c-4b5b-9b9b-2a2a2a2a2a2a";
const CLOSING_EVENT = "pam.folder.access-request-approved";

const event = (overrides: Partial<TEvent> = {}): TEvent => ({
  specversion: "1.0",
  id: "event-1",
  source: "test",
  type: CLOSING_EVENT,
  time: "2026-11-27T19:13:00.000Z",
  data: {
    orgId: ORG_ID,
    projectId: "project-1",
    resourceType: "pam.folder",
    resourceId: "folder-1",
    targetIds: ["request-1"]
  },
  isFinalAttempt: false,
  ...overrides
});

const setup = (errors: string[] = []) => {
  const registry = new AlertProviderRegistry();
  registry.register({
    resourceType: "pam.folder",
    events: [],
    assertPermission: async () => undefined,
    assertResourceInScope: async () => undefined,
    targetId: () => "",
    buildViewUrl: async () => "",
    buildPayload: () => {
      throw new Error("not used");
    },
    messageResolver: {
      openingEvents: ["pam.folder.access-requested"],
      closingEvents: [CLOSING_EVENT],
      resolveTargets: async () => new Map()
    }
  });
  const calls: Record<string, unknown>[] = [];
  const consumer = new AlertMessageResolutionConsumer(registry, {
    resolveMessages: async (input) => {
      calls.push(input);
      return errors;
    }
  });
  return { consumer, calls };
};

describe("AlertMessageResolutionConsumer", () => {
  test("is registered under the name the outbox keys delivery state on", () => {
    expect(setup().consumer.name).toBe(ALERT_MESSAGE_RESOLUTION_CONSUMER);
    expect(ALERT_MESSAGE_RESOLUTION_CONSUMER).toBe("alert-message-resolution");
  });

  test("subscribes only to the providers' closing events and failed updates", () => {
    const { consumer } = setup();
    expect(consumer.subscribesTo(CLOSING_EVENT)).toBe(true);
    expect(consumer.subscribesTo(AlertMessageUpdateFailedEventV1.type)).toBe(true);
    expect(consumer.subscribesTo("pam.folder.access-requested")).toBe(false);
  });

  test("updates the event's targets and reports delivery", async () => {
    const { consumer, calls } = setup();

    const [result] = await consumer.handle([event()]);

    expect(result.status).toBe(EventResultStatus.Delivered);
    expect(calls).toEqual([
      { orgId: ORG_ID, projectId: "project-1", resourceType: "pam.folder", targetIds: ["request-1"] }
    ]);
  });

  test("retries when a Slack edit failed for a transient reason", async () => {
    const { consumer } = setup(["C0123ABCD/1.1: ratelimited"]);

    const [result] = await consumer.handle([event()]);

    expect(result).toMatchObject({ status: EventResultStatus.Retry, error: "C0123ABCD/1.1: ratelimited" });
  });

  test("fails on the last attempt instead of retrying", async () => {
    const { consumer } = setup(["C0123ABCD/1.1: ratelimited"]);

    const [result] = await consumer.handle([event({ isFinalAttempt: true })]);

    expect(result.status).toBe(EventResultStatus.Failed);
  });

  test("fails an event it can't read", async () => {
    const { consumer, calls } = setup();

    const [result] = await consumer.handle([event({ data: { orgId: "not-a-uuid" } })]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(calls).toHaveLength(0);
  });

  test("fails a malformed event for good and names what was wrong", async () => {
    const { consumer, calls } = setup();
    const [result] = await consumer.handle([
      event({ data: { orgId: ORG_ID, resourceType: "pam.folder", targetIds: [] } })
    ]);

    expect(result.status).toBe(EventResultStatus.Failed);
    expect(result.error).toContain("Unreadable alert message resolution payload");
    expect(calls).toHaveLength(0);
  });

  test("handles a batch spanning several orgs, one result per event", async () => {
    const { consumer, calls } = setup();
    const data = (orgId: string, targetId: string) => ({
      orgId,
      projectId: null,
      resourceType: "pam.folder",
      targetIds: [targetId]
    });

    const results = await consumer.handle([
      event({ id: "event-1", data: data(ORG_ID, "request-1") }),
      event({ id: "event-2", data: data(OTHER_ORG_ID, "request-2") }),
      event({ id: "event-3", data: data(ORG_ID, "request-3") })
    ]);

    expect(results.map((result) => [result.id, result.status]).sort()).toEqual([
      ["event-1", EventResultStatus.Delivered],
      ["event-2", EventResultStatus.Delivered],
      ["event-3", EventResultStatus.Delivered]
    ]);
    expect(calls.map((call) => call.targetIds).sort()).toEqual([["request-1"], ["request-2"], ["request-3"]]);
  });
});
