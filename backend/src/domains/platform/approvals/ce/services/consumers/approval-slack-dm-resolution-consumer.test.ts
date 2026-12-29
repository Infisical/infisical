import { randomUUID } from "node:crypto";

import { EventResultStatus, TEvent } from "@app/domains/platform/events/ce/module";

import {
  APPROVAL_SLACK_DM_RESOLUTION_CONSUMER,
  ApprovalSlackDmResolutionConsumer
} from "./approval-slack-dm-resolution-consumer";

const event = (data: unknown, isFinalAttempt = false) =>
  ({ id: randomUUID(), type: "pam.access-request.approved", data, isFinalAttempt }) as unknown as TEvent;

const arrange = (errors: string[] = []) => {
  const rewriteClosed = vi.fn(async () => errors);
  const consumer = new ApprovalSlackDmResolutionConsumer(
    { rewriteClosed },
    { messageClosingKeys: () => new Set(["pam.access-request.approved"]) }
  );
  return { consumer, rewriteClosed };
};

const payload = { orgId: randomUUID(), resourceType: "pam.access-request", targetIds: [randomUUID()] };

describe("ApprovalSlackDmResolutionConsumer", () => {
  it("should keep the name the outbox keys delivery state on", () => {
    expect(arrange().consumer.name).toBe("approval-slack-dm-resolution");
    expect(APPROVAL_SLACK_DM_RESOLUTION_CONSUMER).toBe("approval-slack-dm-resolution");
  });

  it("should subscribe to the events that close a request's messages", () => {
    // Setup
    const { consumer } = arrange();

    // Action and assert
    expect(consumer.subscribesTo("pam.access-request.approved")).toBe(true);
    expect(consumer.subscribesTo("pam.access-request.created")).toBe(false);
  });

  it("should deliver an event whose DMs were all rewritten", async () => {
    // Setup
    const { consumer, rewriteClosed } = arrange();
    const closed = event(payload);

    // Action
    const results = await consumer.handle([closed]);

    // Assert
    expect(results).toEqual([{ id: closed.id, status: EventResultStatus.Delivered }]);
    expect(rewriteClosed).toHaveBeenCalledWith(payload);
  });

  it.each([
    [false, EventResultStatus.Retry],
    [true, EventResultStatus.Failed]
  ])("should answer a DM Slack refused (final attempt: %s) with %s", async (isFinalAttempt, status) => {
    // Setup
    const { consumer } = arrange(["D1/1.1: ratelimited"]);
    const closed = event(payload, isFinalAttempt);

    // Action
    const results = await consumer.handle([closed]);

    // Assert
    expect(results).toEqual([{ id: closed.id, status, error: "D1/1.1: ratelimited" }]);
  });

  it("should fail an unreadable payload", async () => {
    // Setup
    const { consumer, rewriteClosed } = arrange();
    const unreadable = event({ orgId: "nope" });

    // Action
    const results = await consumer.handle([unreadable]);

    // Assert
    expect(results).toEqual([
      { id: unreadable.id, status: EventResultStatus.Failed, error: "Unreadable alert event payload" }
    ]);
    expect(rewriteClosed).not.toHaveBeenCalled();
  });
});
