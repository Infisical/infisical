import { PrivilegeGrantsDeletedEvent } from "@app/domains/platform/access-control/ce/module";
import { EventResultStatus, TEvent } from "@app/domains/platform/events/ce/module";

import { ApprovalRequestGrantStatus } from "../../models/enums";
import { buildApprovals } from "../../testing/build-approvals";

const eventFor = (grantIds: unknown, overrides: Partial<TEvent> = {}): TEvent => ({
  specversion: "1.0",
  id: "event-1",
  source: "test",
  type: PrivilegeGrantsDeletedEvent.type,
  time: "2026-12-17T10:00:00.000Z",
  data: { grantIds },
  isFinalAttempt: false,
  ...overrides
});

describe("PrivilegeGrantsDeletedConsumer", () => {
  test("should revoke the active grants the event names and leave closed ones alone", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy();
    const active = await h.seed.grant(await h.seed.request(policy));
    const expired = await h.seed.grant(await h.seed.request(policy));
    const stored = (await h.stores.approvalGrantStore.findById(expired.id))!;
    stored.expire();
    await h.stores.approvalGrantStore.save(stored);
    const untouched = await h.seed.grant(await h.seed.request(policy));

    // Action
    const [result] = await h.module.privilegeGrantsDeletedConsumer.handle([eventFor([active.id, expired.id])]);

    // Assert
    const status = async (id: string) => (await h.stores.approvalGrantStore.findById(id))?.toJSON();
    expect(result.status).toBe(EventResultStatus.Delivered);
    expect([(await status(active.id))?.status, (await status(active.id))?.revokedByUserId]).toEqual([
      ApprovalRequestGrantStatus.Revoked,
      null
    ]);
    expect((await status(expired.id))?.status).toBe(ApprovalRequestGrantStatus.Expired);
    expect((await status(untouched.id))?.status).toBe(ApprovalRequestGrantStatus.Active);
  });

  test("should subscribe only to the privilege grants deleted event", () => {
    // Setup
    const h = buildApprovals();

    // Action
    const subscribed = [PrivilegeGrantsDeletedEvent.type, "com.infisical.other.thing.done.v1"].map((type) =>
      h.module.privilegeGrantsDeletedConsumer.subscribesTo(type)
    );

    // Assert
    expect(subscribed).toEqual([true, false]);
  });
});
