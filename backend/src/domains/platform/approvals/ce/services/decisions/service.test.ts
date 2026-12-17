import { randomUUID } from "node:crypto";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

import { ApproverIdentity } from "../../models/approver-identity";
import {
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus
} from "../../models/enums";
import { approvalUser } from "../../testing/approval-actor-fixture";
import { groupApprover, step, userApprover } from "../../testing/approvals-fixture";
import { buildApprovals } from "../../testing/build-approvals";
import { FakeApprovalType } from "../../testing/fake-approval-type";

const NOW = new Date("2026-12-17T10:00:00Z");
const HOUR = 60 * 60 * 1000;

const setup = async ({ requiredApprovals = 1, approverCount = 1 } = {}) => {
  const type = new FakeApprovalType();
  const h = buildApprovals({ types: [type], now: () => NOW });
  const approverIds = Array.from({ length: approverCount }, () => randomUUID());
  const policy = await h.seed.policy({ steps: [step(approverIds.map(userApprover), requiredApprovals)] });
  const approvers = approverIds.map((id) => approvalUser({ orgId: policy.organizationId, id }));
  return { h, type, policy, approvers };
};

const grantsFor = async (h: ReturnType<typeof buildApprovals>, requestId: string) =>
  h.stores.approvalGrantStore.listByRequestIds([requestId]);

describe("ApprovalDecisionService.approveRequest", () => {
  test("should approve the request and issue its grant when the last step completes", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const request = await h.seed.request(policy, { payload: { resourceId: "db-1" } });

    // Action
    await h.decisions.approveRequest(request.id, { comment: "ok" }, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Approved);
    const grants = await grantsFor(h, request.id);
    expect(grants.map((grant) => [grant.attributes, grant.status])).toEqual([
      [{ resourceId: "db-1" }, ApprovalRequestGrantStatus.Active]
    ]);
  });

  test("should run the grant hook and then the approval routine after the approval commits", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup();
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.approveRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    const [grant] = await grantsFor(h, request.id);
    expect(type.calls).toEqual([
      { hook: "prepareGrant", requestId: request.id, bypassReason: null },
      { hook: "afterGrantIssued", requestId: request.id, grantId: grant.id },
      { hook: "postApprovalRoutine", requestId: request.id, actorId: approvers[0].id }
    ]);
    expect(h.events.emittedInTransaction.flatMap(({ events }) => events.map((event) => event.type))).toEqual([
      "approvals.request.approved"
    ]);
  });

  test("should leave the request pending and prepare no grant when the step needs another approval", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup({ requiredApprovals: 2, approverCount: 2 });
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.approveRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    const stored = await h.stores.approvalRequestStore.findById(request.id);
    expect([stored?.status, stored?.steps[0].approvals.length]).toEqual([ApprovalRequestStatus.Pending, 1]);
    expect(type.calls).toEqual([]);
    expect(await grantsFor(h, request.id)).toEqual([]);
  });

  test("should refuse an approver removed from the approving group between the check and the lock", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type], now: () => NOW });
    const orgId = randomUUID();
    const approver = approvalUser({ orgId });
    const groupId = h.directory.addGroup(orgId, [approver.id]);
    const policy = await h.seed.policy({ organizationId: orgId, steps: [step([groupApprover(groupId)])] });
    const request = await h.seed.request(policy);
    h.directory.onceAfterGroupRead(async () => h.directory.removeFromGroup(groupId, approver.id));

    // Action
    const approved = h.decisions.approveRequest(request.id, {}, approver, ApprovalPolicyType.PamAccess);

    // Assert
    await expect(approved).rejects.toThrow(
      new PermissionDeniedError({ message: "You are not an eligible approver for this step" })
    );
    const stored = await h.stores.approvalRequestStore.findById(request.id);
    expect([stored?.status, stored?.steps[0].approvals]).toEqual([ApprovalRequestStatus.Pending, []]);
  });

  test("should approve through a group the approver belongs to", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type], now: () => NOW });
    const orgId = randomUUID();
    const approver = approvalUser({ orgId });
    const groupId = h.directory.addGroup(orgId, [approver.id]);
    const policy = await h.seed.policy({ organizationId: orgId, steps: [step([groupApprover(groupId)])] });
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.approveRequest(request.id, {}, approver, ApprovalPolicyType.PamAccess);

    // Assert
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Approved);
  });

  test("should complete the request when another approval landed between the read and the lock", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup({ requiredApprovals: 2, approverCount: 2 });
    const request = await h.seed.request(policy);
    h.stores.approvalRequestStore.onceAfterFindById(async () => {
      const concurrent = (await h.stores.approvalRequestStore.findById(request.id))!;
      concurrent.approve(ApproverIdentity.of(approvers[0].id, []), null, NOW);
      await h.stores.approvalRequestStore.save(concurrent);
    });

    // Action
    await h.decisions.approveRequest(request.id, {}, approvers[1], ApprovalPolicyType.PamAccess);

    // Assert
    const stored = await h.stores.approvalRequestStore.findById(request.id);
    expect([stored?.status, stored?.steps[0].approvals.map((approval) => approval.approverUserId)]).toEqual([
      ApprovalRequestStatus.Approved,
      [approvers[0].id, approvers[1].id]
    ]);
    expect(await grantsFor(h, request.id)).toHaveLength(1);
    expect(type.hooks("prepareGrant")).toHaveLength(1);
  });

  test("should expire an overdue request and refuse the approval", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const request = await h.seed.request(policy, { expiresAt: new Date(NOW.getTime() - HOUR) });

    // Action
    const approved = h.decisions.approveRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    await expect(approved).rejects.toThrow(new RuleViolationError({ message: "Request has expired" }));
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Expired);
    expect(h.events.emittedInTransaction.flatMap(({ events }) => events.map((event) => event.type))).toEqual([
      "approvals.request.expired"
    ]);
  });

  test("should refuse an actor whose OAuth token is narrowed to scopes", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const request = await h.seed.request(policy);
    const narrowed = approvalUser({ orgId: policy.organizationId, id: approvers[0].id, oauthScopes: [] });

    // Action
    const approved = h.decisions.approveRequest(request.id, {}, narrowed, ApprovalPolicyType.PamAccess);

    // Assert
    await expect(approved).rejects.toThrow(
      new PermissionDeniedError({
        message:
          "An OAuth application with scoped access cannot approve, reject, or bypass approval requests. Sign in to Infisical to review this request."
      })
    );
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });

  test("should refuse an approver who already approved the step", async () => {
    // Setup
    const { h, policy, approvers } = await setup({ requiredApprovals: 2, approverCount: 2 });
    const request = await h.seed.request(policy);
    await h.decisions.approveRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Action
    const again = h.decisions.approveRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    await expect(again).rejects.toThrow(new RuleViolationError({ message: "You have already approved this request" }));
  });

  test("should refuse an actor from another org", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const request = await h.seed.request(policy);
    const outsider = approvalUser({ orgId: randomUUID(), id: approvers[0].id });

    // Action
    const approved = h.decisions.approveRequest(request.id, {}, outsider, ApprovalPolicyType.PamAccess);

    // Assert
    await expect(approved).rejects.toThrow(PermissionDeniedError);
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });
});

describe("ApprovalDecisionService.rejectRequest", () => {
  test("should record the rejection with its comment", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.rejectRequest(request.id, { comment: "Not today" }, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    const stored = await h.stores.approvalRequestStore.findById(request.id);
    expect(stored?.status).toBe(ApprovalRequestStatus.Rejected);
    expect(stored?.steps[0].approvals.map((approval) => [approval.approverUserId, approval.decision, approval.comment])).toEqual([
      [approvers[0].id, ApprovalRequestApprovalDecision.Rejected, "Not today"]
    ]);
  });

  test("should run the rejection routine and issue no grant", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup();
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.rejectRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    expect(type.calls).toEqual([
      { hook: "postRejectionRoutine", requestId: request.id, status: ApprovalRequestStatus.Rejected }
    ]);
    expect(await grantsFor(h, request.id)).toEqual([]);
    expect(h.events.emitted.map((event) => event.type)).toEqual(["approvals.request.rejected"]);
  });

  test("should refuse an actor the step does not name", async () => {
    // Setup
    const { h, policy } = await setup();
    const request = await h.seed.request(policy);

    // Action
    const rejected = h.decisions.rejectRequest(
      request.id,
      {},
      approvalUser({ orgId: policy.organizationId }),
      ApprovalPolicyType.PamAccess
    );

    // Assert
    await expect(rejected).rejects.toThrow("You are not an eligible approver for this step");
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });
});
