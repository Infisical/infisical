import { describe, expect, test, vi } from "vitest";

import { EventResultStatus, TEvent } from "@app/domains/platform/events/ce/module";
import {
  PAM_FOLDER_RESOURCE_TYPE,
  PamAccessRequestEvent
} from "@app/ee/services/pam-access-request/pam-access-request-events";

import { pamSlackRequestCardConsumerFactory } from "./pam-slack-request-card-consumer";

const ORG_ID = "6f9619ff-8b86-4011-b42d-00c04fc964ff";
const REQUEST_ID = "f47ac10b-58cc-4372-a567-0e02b2c3d479";

const event = (isFinalAttempt: boolean) =>
  ({
    id: "event-1",
    type: PamAccessRequestEvent.Approved,
    isFinalAttempt,
    data: { orgId: ORG_ID, resourceType: PAM_FOLDER_RESOURCE_TYPE, targetIds: [REQUEST_ID] }
  }) as unknown as TEvent;

describe("pamSlackRequestCardConsumer", () => {
  test("subscribes to break-glass approvals", () => {
    const consumer = pamSlackRequestCardConsumerFactory({ pamSlackRequestService: { syncCards: vi.fn() } });
    expect(consumer.subscribesTo(PamAccessRequestEvent.Bypassed)).toBe(true);
  });

  test.each([
    [false, EventResultStatus.Retry],
    [true, EventResultStatus.Failed]
  ])("a Slack failure on final attempt %s returns %s", async (isFinalAttempt, expected) => {
    const consumer = pamSlackRequestCardConsumerFactory({
      pamSlackRequestService: { syncCards: vi.fn(async () => ["card: rate-limited"]) }
    });
    const [result] = await consumer.handle([event(isFinalAttempt)]);
    expect(result).toMatchObject({ status: expected });
  });

  test("a synced card is delivered", async () => {
    const consumer = pamSlackRequestCardConsumerFactory({
      pamSlackRequestService: { syncCards: vi.fn(async () => []) }
    });
    const [result] = await consumer.handle([event(false)]);
    expect(result).toMatchObject({ status: EventResultStatus.Delivered });
  });
});
