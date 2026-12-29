import { randomUUID } from "node:crypto";

import { PermissionDeniedError } from "@app/domains/lib/errors";

import {
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus
} from "../models/enums";
import { approvalUser } from "../testing/approval-actor-fixture";
import { step, userApprover } from "../testing/approvals-fixture";
import { buildApprovals } from "../testing/build-approvals";
import { FakeApprovalType } from "../testing/fake-approval-type";

const NOW = new Date("2026-12-17T10:00:00Z");

const setup = async ({ allowsSelfRejection = false } = {}) => {
  const type = new FakeApprovalType();
  type.requests.requesterCanReject = allowsSelfRejection;
  const h = buildApprovals({ types: [type], now: () => NOW });
  const approverId = randomUUID();
  const policy = await h.seed.policy({ steps: [step([userApprover(approverId)])] });
  const requesterId = randomUUID();
  const request = await h.seed.request(policy, { requesterId });
  const requester = approvalUser({ orgId: policy.organizationId, id: requesterId });
  const approver = approvalUser({ orgId: policy.organizationId, id: approverId });
  return { h, policy, request, requester, approver };
};

describe("self-rejection", () => {
  test("should let the requester reject their own request when the type allows it", async () => {
    // Setup
    const { h, request, requester } = await setup({ allowsSelfRejection: true });

    // Action
    await h.decisions.rejectRequest(request.id, {}, requester, ApprovalPolicyType.PamAccess);

    // Assert
    const stored = (await h.stores.approvalRequestStore.findById(request.id))!;
    expect(stored.status).toBe(ApprovalRequestStatus.Rejected);
    expect(stored.steps[0].approvals.map((approval) => [approval.approverUserId, approval.decision])).toEqual([
      [requester.id, ApprovalRequestApprovalDecision.Rejected]
    ]);
  });

  test("should refuse a requester who is not an approver when the type doesn't allow it", async () => {
    // Setup
    const { h, request, requester } = await setup();

    // Action
    const rejected = h.decisions.rejectRequest(request.id, {}, requester, ApprovalPolicyType.PamAccess);

    // Assert
    await expect(rejected).rejects.toThrow(PermissionDeniedError);
  });
});

describe("ApprovalRequestService.within(tx) pending requests", () => {
  test("should restart pending requests from the first step with the policy's current approvers", async () => {
    // Setup
    const { h, policy, request, approver } = await setup();
    const newApproverId = randomUUID();
    await h.decisions.rejectRequest((await h.seed.request(policy)).id, {}, approver, ApprovalPolicyType.PamAccess);

    // Action
    const locked = await h.memory.transactionRunner.run(async ({ tx }) => {
      await h.policies.within(tx).changePolicy(policy.id, { steps: [step([userApprover(newApproverId)])] });
      const count = await h.requests.within(tx).lockPendingRequests(policy.id);
      await h.requests.within(tx).resnapshotPendingSteps(policy.id);
      return count;
    });

    // Assert
    const stored = (await h.stores.approvalRequestStore.findById(request.id))!;
    expect(locked).toBe(1);
    expect([stored.toJSON().currentStep, stored.steps.length, stored.steps[0].approvers]).toEqual([
      1,
      1,
      [userApprover(newApproverId)]
    ]);
  });
});

describe("ApprovalPolicyService.within(tx).changePolicy", () => {
  test("should change only the machine identity bypass when that is all it is given", async () => {
    // Setup
    const { h, policy } = await setup();

    // Action
    await h.memory.transactionRunner.run(async ({ tx }) =>
      h.policies.within(tx).changePolicy(policy.id, { bypassForMachineIdentities: true })
    );

    // Assert
    const stored = (await h.stores.approvalPolicyStore.findById(policy.id))!.toJSON();
    expect([stored.bypassForMachineIdentities, stored.name, stored.steps]).toEqual([true, policy.name, policy.steps]);
  });
});

describe("product-authorized closures", () => {
  test("should revoke an active grant once", async () => {
    // Setup
    const { h, request } = await setup();
    const grant = await h.seed.grant(request);

    // Action
    const [first, second] = await h.memory.transactionRunner.run(async ({ tx }) => [
      await h.grants.within(tx).revokeActive(grant.id, "admin-1"),
      await h.grants.within(tx).revokeActive(grant.id, "admin-1")
    ]);

    // Assert
    expect([first?.status, first?.revokedByUserId, second]).toEqual([
      ApprovalRequestGrantStatus.Revoked,
      "admin-1",
      null
    ]);
  });

  test("should delete a policy, cancelling its pending requests and revoking its grants", async () => {
    // Setup
    const { h, policy, request } = await setup();
    const approved = await h.seed.request(policy);
    const grant = await h.seed.grant(approved);

    // Action
    const revoked = await h.memory.transactionRunner.run(({ tx }) =>
      h.lifecycle.within(tx).deletePolicy(policy.id, { revokedByUserId: null })
    );

    // Assert
    expect(revoked.map((candidate) => candidate.id)).toEqual([grant.id]);
    expect(await h.stores.approvalPolicyStore.findById(policy.id)).toBeNull();
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Cancelled);
  });

  test("should cancel a pending request once", async () => {
    // Setup
    const { h, request } = await setup();

    // Action
    const first = await h.lifecycle.cancelPendingRequest(request.id);
    const second = await h.lifecycle.cancelPendingRequest(request.id);

    // Assert
    expect([first?.status, second]).toEqual([ApprovalRequestStatus.Cancelled, null]);
  });

  test("should expire a pending request only once it is past its expiry", async () => {
    // Setup
    const { h, policy } = await setup();
    const current = await h.seed.request(policy, { expiresAt: new Date(NOW.getTime() + 1000) });
    const overdue = await h.seed.request(policy, { expiresAt: new Date(NOW.getTime() - 1000) });

    // Action
    await h.lifecycle.expireRequestIfOverdue(current.id);
    await h.lifecycle.expireRequestIfOverdue(overdue.id);

    // Assert
    expect((await h.stores.approvalRequestStore.findById(current.id))?.status).toBe(ApprovalRequestStatus.Pending);
    expect((await h.stores.approvalRequestStore.findById(overdue.id))?.status).toBe(ApprovalRequestStatus.Expired);
  });
});
