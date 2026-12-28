import { RuleViolationError } from "@app/domains/lib/errors";

import { ApprovalRequestGrantStatus, ApprovalRequestStatus } from "../../models/enums";
import { buildApprovals } from "../../testing/build-approvals";

const NOW = new Date("2026-12-17T10:00:00Z");

const setup = async () => {
  const h = buildApprovals({ now: () => NOW });
  const policy = await h.seed.policy({ steps: [] });
  return { h, policy };
};

describe("ApprovalLifecycleService.within(tx) delegated closures", () => {
  test("should approve a pending request for the delegate and issue the prepared grant", async () => {
    // Setup
    const { h, policy } = await setup();
    const request = await h.seed.request(policy);

    // Action
    const { request: closed, grant } = await h.memory.transactionRunner.run(async ({ tx }) => {
      await h.lifecycle.within(tx).lockRequest(request.id);
      return h.lifecycle.within(tx).closeByDelegate(request.id, {
        decision: ApprovalRequestStatus.Approved,
        grant: { attributes: { scope: "db" }, expiresAt: null }
      });
    });

    // Assert
    expect(closed.status).toBe(ApprovalRequestStatus.Approved);
    expect([grant?.requestId, grant?.status, grant?.attributes]).toEqual([
      request.id,
      ApprovalRequestGrantStatus.Active,
      { scope: "db" }
    ]);
  });

  test("should reject for the delegate without a grant", async () => {
    // Setup
    const { h, policy } = await setup();
    const request = await h.seed.request(policy);

    // Action
    const { request: closed, grant } = await h.memory.transactionRunner.run(({ tx }) =>
      h.lifecycle.within(tx).closeByDelegate(request.id, { decision: ApprovalRequestStatus.Rejected, grant: null })
    );

    // Assert
    expect([closed.status, grant]).toEqual([ApprovalRequestStatus.Rejected, null]);
  });

  test("should refuse a delegate's decision on a request no longer pending", async () => {
    // Setup
    const { h, policy } = await setup();
    const request = await h.seed.request(policy);
    await h.lifecycle.cancelPendingRequest(request.id);

    // Action
    const closed = h.memory.transactionRunner.run(({ tx }) =>
      h.lifecycle.within(tx).closeByDelegate(request.id, { decision: ApprovalRequestStatus.Approved, grant: null })
    );

    // Assert
    await expect(closed).rejects.toThrow(RuleViolationError);
  });

  test("should close a pending request once, as cancelled or expired", async () => {
    // Setup
    const { h, policy } = await setup();
    const pending = await h.seed.request(policy);
    const overdue = await h.seed.request(policy, { expiresAt: new Date(NOW.getTime() - 1000) });

    // Action
    const results = await h.memory.transactionRunner.run(async ({ tx }) => [
      await h.lifecycle.within(tx).closePendingRequest(pending.id, ApprovalRequestStatus.Cancelled),
      await h.lifecycle.within(tx).closePendingRequest(pending.id, ApprovalRequestStatus.Cancelled),
      await h.lifecycle.within(tx).closePendingRequest(overdue.id, ApprovalRequestStatus.Expired)
    ]);

    // Assert
    expect(results).toEqual([true, false, true]);
    expect((await h.stores.approvalRequestStore.findById(overdue.id))?.status).toBe(ApprovalRequestStatus.Expired);
  });
});
