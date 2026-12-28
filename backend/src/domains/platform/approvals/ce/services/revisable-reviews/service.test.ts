import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { ApprovalPolicy } from "../../models/approval-policy";
import { AUTO_APPROVAL_UNUSED_CONSTRAINT, TAutoApprovalEvidence } from "../../models/auto-approval-types";
import {
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestStatus,
  ApprovalRequestStepStatus
} from "../../models/enums";
import { groupApprover, step, userApprover } from "../../testing/approvals-fixture";
import { buildApprovals } from "../../testing/build-approvals";

const NOW = new Date("2026-12-17T10:00:00Z");

// The approving rule has a "ticket not used before" check, so approving claims the ticket.
const evidence = (approvedByRuleId: string | null, stableId = "PROJ-1"): TAutoApprovalEvidence => ({
  version: 1,
  evaluatedAt: NOW.toISOString(),
  approvedByRuleId,
  inputs: [
    {
      inputId: "input-1",
      connectionId: "jira-connection",
      subject: "jira-ticket",
      stableId,
      id: stableId,
      label: "Jira ticket",
      value: stableId,
      url: null
    }
  ],
  subjects: [],
  rules: approvedByRuleId
    ? [
        {
          id: approvedByRuleId,
          name: "Approved tickets",
          passed: true,
          conditions: [
            {
              id: "condition-1",
              connectionId: "jira-connection",
              subject: "jira-ticket",
              constraint: AUTO_APPROVAL_UNUSED_CONSTRAINT,
              values: [],
              description: "",
              passed: true,
              reason: null
            }
          ]
        }
      ]
    : []
});

const setup = async (approvers = [userApprover(randomUUID())], requiredApprovals = 1) => {
  const h = buildApprovals({ now: () => NOW });
  const policy = await h.seed.policy({
    type: ApprovalPolicyType.SecretChange,
    steps: [step(approvers, requiredApprovals)]
  });
  const open = (target: ApprovalPolicy = policy) =>
    h.memory.transactionRunner.run(({ tx }) =>
      h.revisableReviews.within(tx).openRequest({
        projectId: target.projectId,
        organizationId: target.organizationId,
        policy: {
          id: target.id,
          type: target.type,
          scopeType: target.scopeType,
          scopeId: target.scopeId,
          steps: target.steps
        },
        requesterUserId: randomUUID(),
        requesterName: "Rae",
        requesterEmail: "rae@example.com",
        requestData: {}
      })
    );
  const inTx = <T>(work: (tx: Parameters<typeof h.revisableReviews.within>[0]) => Promise<T>) =>
    h.memory.transactionRunner.run(({ tx }) => work(tx));
  return { h, policy, open, inTx };
};

describe("ApprovalRevisableReviewService", () => {
  test("should open a request that stays open with its first step in progress", async () => {
    // Setup
    const { open } = await setup();

    // Action
    const request = await open();

    // Assert
    expect([request.status, request.steps[0].status]).toEqual([
      ApprovalRequestStatus.Open,
      ApprovalRequestStepStatus.InProgress
    ]);
  });

  test("should replace a reviewer's earlier decision instead of adding another", async () => {
    // Setup
    const reviewerId = randomUUID();
    const { h, open, inTx } = await setup([userApprover(reviewerId)]);
    const request = await open();
    const first = await inTx((tx) =>
      h.revisableReviews
        .within(tx)
        .review(request.id, { userId: reviewerId, decision: ApprovalRequestApprovalDecision.Approved, comment: "ok" })
    );

    // Action
    const revised = await inTx((tx) =>
      h.revisableReviews
        .within(tx)
        .review(request.id, { userId: reviewerId, decision: ApprovalRequestApprovalDecision.Rejected, comment: "no" })
    );

    // Assert
    const stored = await h.stores.approvalRequestStore.findById(request.id);
    expect(revised.id).toBe(first.id);
    expect(stored?.status).toBe(ApprovalRequestStatus.Open);
    expect(stored?.steps[0].approvals.map((approval) => [approval.decision, approval.comment])).toEqual([
      [ApprovalRequestApprovalDecision.Rejected, "no"]
    ]);
  });

  test("should withdraw an auto-approval when a reviewer rejects", async () => {
    // Setup
    const reviewerId = randomUUID();
    const { h, open, inTx } = await setup([userApprover(reviewerId)]);
    const request = await open();
    await inTx((tx) => h.revisableReviews.within(tx).recordAutoApproval(request.id, evidence("rule-1")));

    // Action
    await inTx((tx) =>
      h.revisableReviews
        .within(tx)
        .review(request.id, { userId: reviewerId, decision: ApprovalRequestApprovalDecision.Rejected })
    );

    // Assert
    const stored = await h.stores.approvalRequestStore.findById(request.id);
    expect([stored?.autoApprovedAt, stored?.hasRejection()]).toEqual([null, true]);
  });

  test("should keep an auto-approval when a reviewer approves", async () => {
    // Setup
    const reviewerId = randomUUID();
    const { h, open, inTx } = await setup([userApprover(reviewerId)]);
    const request = await open();
    await inTx((tx) => h.revisableReviews.within(tx).recordAutoApproval(request.id, evidence("rule-1")));

    // Action
    await inTx((tx) =>
      h.revisableReviews
        .within(tx)
        .review(request.id, { userId: reviewerId, decision: ApprovalRequestApprovalDecision.Approved })
    );

    // Assert
    const stored = await h.stores.approvalRequestStore.findById(request.id);
    expect([stored?.autoApprovedAt, stored?.status]).toEqual([NOW, ApprovalRequestStatus.Open]);
  });

  test("should judge a step with enough approvals satisfied even when another reviewer rejected", async () => {
    // Setup
    const approverId = randomUUID();
    const rejecterId = randomUUID();
    const { h, open, inTx } = await setup([userApprover(approverId), userApprover(rejecterId)]);
    const request = await open();
    for (const [userId, decision] of [
      [approverId, ApprovalRequestApprovalDecision.Approved],
      [rejecterId, ApprovalRequestApprovalDecision.Rejected]
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      await inTx((tx) => h.revisableReviews.within(tx).review(request.id, { userId, decision }));
    }

    // Action
    const reviewed = (await h.stores.approvalRequestStore.findById(request.id))!.toJSON();
    const shortfall = h.revisableReviews.reviewShortfall(reviewed, await h.revisableReviews.liveApproversOf(reviewed));

    // Assert
    expect(shortfall).toBeNull();
    expect(reviewed.status).toBe(ApprovalRequestStatus.Open);
  });

  test("should stop counting an approval its reviewer changed to a rejection", async () => {
    // Setup
    const reviewerId = randomUUID();
    const { h, open, inTx } = await setup([userApprover(reviewerId)]);
    const request = await open();
    for (const decision of [ApprovalRequestApprovalDecision.Approved, ApprovalRequestApprovalDecision.Rejected]) {
      // eslint-disable-next-line no-await-in-loop
      await inTx((tx) => h.revisableReviews.within(tx).review(request.id, { userId: reviewerId, decision }));
    }

    // Action
    const reviewed = (await h.stores.approvalRequestStore.findById(request.id))!.toJSON();
    const shortfall = h.revisableReviews.reviewShortfall(reviewed, await h.revisableReviews.liveApproversOf(reviewed));

    // Assert
    expect(shortfall).toEqual({ stepNumber: 1, requiredApprovals: 1, approvedCount: 0 });
  });

  test("should judge the reviews against the approvers and count the request was opened with, not the policy's current ones", async () => {
    // Setup
    const originalId = randomUUID();
    const addedId = randomUUID();
    const { h, policy, open, inTx } = await setup([userApprover(originalId)]);
    const request = await open();
    await inTx((tx) =>
      h.policies.within(tx).changePolicy(policy.id, {
        steps: [step([userApprover(addedId), userApprover(randomUUID())], 2)]
      })
    );
    await inTx((tx) =>
      h.revisableReviews
        .within(tx)
        .review(request.id, { userId: originalId, decision: ApprovalRequestApprovalDecision.Approved })
    );

    // Action
    const reviewed = (await h.stores.approvalRequestStore.findById(request.id))!.toJSON();
    const liveApprovers = await h.revisableReviews.liveApproversOf(reviewed);

    // Assert
    expect(h.revisableReviews.reviewShortfall(reviewed, liveApprovers)).toBeNull();
    expect([...liveApprovers.values()]).toEqual([new Set([originalId])]);
  });

  test("should count only approvals from approvers still eligible when judging the reviews", async () => {
    // Setup
    const leaverId = randomUUID();
    const stayerId = randomUUID();
    const { h, open, inTx } = await setup();
    const groupId = h.directory.addGroup(randomUUID(), [leaverId, stayerId]);
    const policy = await h.seed.policy({
      type: ApprovalPolicyType.SecretChange,
      steps: [step([groupApprover(groupId)], 2)]
    });
    const request = await open(policy);
    for (const userId of [leaverId, stayerId]) {
      // eslint-disable-next-line no-await-in-loop
      await inTx((tx) =>
        h.revisableReviews.within(tx).review(request.id, { userId, decision: ApprovalRequestApprovalDecision.Approved })
      );
    }
    const reviewed = (await h.stores.approvalRequestStore.findById(request.id))!.toJSON();
    const satisfied = h.revisableReviews.reviewShortfall(reviewed, await h.revisableReviews.liveApproversOf(reviewed));
    h.directory.removeFromGroup(groupId, leaverId);

    // Action
    const shortfall = h.revisableReviews.reviewShortfall(reviewed, await h.revisableReviews.liveApproversOf(reviewed));

    // Assert
    expect(satisfied).toBeNull();
    expect(shortfall).toEqual({ stepNumber: 1, requiredApprovals: 2, approvedCount: 1 });
  });

  test("should judge an auto-approved request satisfied without reviews", async () => {
    // Setup
    const { h, open, inTx } = await setup();
    const request = await open();

    // Action
    const approved = await inTx((tx) =>
      h.revisableReviews.within(tx).recordAutoApproval(request.id, evidence("rule-1"))
    );

    // Assert
    expect(approved.autoApprovedAt).toEqual(NOW);
    expect(h.revisableReviews.reviewShortfall(approved, new Map())).toBeNull();
  });

  test("should record a check no rule approved without approving the request", async () => {
    // Setup
    const { h, open, inTx } = await setup();
    const request = await open();

    // Action
    const checked = await inTx((tx) => h.revisableReviews.within(tx).recordAutoApproval(request.id, evidence(null)));

    // Assert
    expect([checked.autoApprovedAt, checked.autoApprovalEvidence]).toEqual([null, evidence(null)]);
  });

  test("should refuse a record another request on the policy was auto-approved with", async () => {
    // Setup
    const { h, open, inTx } = await setup();
    const first = await open();
    const second = await open();
    await inTx((tx) => h.revisableReviews.within(tx).recordAutoApproval(first.id, evidence("rule-1")));

    // Action
    const claim = inTx((tx) => h.revisableReviews.within(tx).recordAutoApproval(second.id, evidence("rule-1")));

    // Assert
    await expect(claim).rejects.toThrow("Jira ticket PROJ-1 was just used for another request");
    expect(
      await h.revisableReviews.isAutoApprovalRecordUsed({
        policyId: first.policyId!,
        connectionId: "jira-connection",
        subject: "jira-ticket",
        stableId: "PROJ-1",
        recordId: "PROJ-1"
      })
    ).toBe(true);
  });

  test("should close a request on merge and refuse to merge it again", async () => {
    // Setup
    const { h, open, inTx } = await setup();
    const request = await open();

    // Action
    const merged = await inTx((tx) => h.revisableReviews.within(tx).merge(request.id));
    const again = inTx((tx) => h.revisableReviews.within(tx).merge(request.id));

    // Assert
    expect(merged.status).toBe(ApprovalRequestStatus.Closed);
    await expect(again).rejects.toThrow("You can only merge open approval requests");
  });

  test("should close and reopen a request, refusing a move to the state it is already in", async () => {
    // Setup
    const { h, open, inTx } = await setup();
    const request = await open();

    // Action
    const closed = await inTx((tx) => h.revisableReviews.within(tx).close(request.id));
    const closedAgain = await inTx((tx) => h.revisableReviews.within(tx).close(request.id)).catch(
      (error: Error) => error
    );
    const reopened = await inTx((tx) => h.revisableReviews.within(tx).reopen(request.id));
    const reopenedAgain = await inTx((tx) => h.revisableReviews.within(tx).reopen(request.id)).catch(
      (error: Error) => error
    );

    // Assert
    expect([closed.status, reopened.status]).toEqual([ApprovalRequestStatus.Closed, ApprovalRequestStatus.Open]);
    expect([(closedAgain as Error).message, (reopenedAgain as Error).message]).toEqual([
      "Approval request is already closed",
      "Approval request is already open"
    ]);
  });

  test("should refuse a review on a closed request", async () => {
    // Setup
    const reviewerId = randomUUID();
    const { h, open, inTx } = await setup([userApprover(reviewerId)]);
    const request = await open();
    await inTx((tx) => h.revisableReviews.within(tx).close(request.id));

    // Action
    const review = inTx((tx) =>
      h.revisableReviews
        .within(tx)
        .review(request.id, { userId: reviewerId, decision: ApprovalRequestApprovalDecision.Approved })
    );

    // Assert
    await expect(review).rejects.toThrow(RuleViolationError);
  });

  test("should close a deleted policy's open requests", async () => {
    // Setup
    const { h, policy, open, inTx } = await setup();
    const request = await open();

    // Action
    await inTx((tx) => h.lifecycle.within(tx).deletePolicy(policy.id, { revokedByUserId: null }));

    // Assert
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Closed);
  });
});
