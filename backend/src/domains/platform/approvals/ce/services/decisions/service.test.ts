import { randomUUID } from "node:crypto";

import { ReadFrom } from "@app/domains/lib/data-access";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

import { ApproverIdentity } from "../../models/approver-identity";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApproverType,
  EnforcementLevel
} from "../../models/enums";
import { approvalUser } from "../../testing/approval-actor-fixture";
import { groupApprover, step, userApprover } from "../../testing/approvals-fixture";
import { buildApprovals } from "../../testing/build-approvals";
import { FakeApprovalType } from "../../testing/fake-approval-type";

const NOW = new Date("2026-12-17T10:00:00Z");
const HOUR = 60 * 60 * 1000;

const setup = async ({
  requiredApprovals = 1,
  approverCount = 1,
  kind = "grant"
}: { requiredApprovals?: number; approverCount?: number; kind?: FakeApprovalType["kind"] } = {}) => {
  const type = new FakeApprovalType();
  type.kind = kind;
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

  test("should prepare the grant, then run its hook in the approval's transaction", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup();
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.approveRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    const [grant] = await grantsFor(h, request.id);
    expect(type.calls).toEqual([
      { hook: "prepare", requestId: request.id, bypassReason: null },
      { hook: "applyInTransaction", requestId: request.id, grantId: grant.id }
    ]);
    expect(h.events.emittedInTransaction.flatMap(({ events }) => events.map((event) => event.type))).toEqual([
      "approvals.request.approved"
    ]);
  });

  test("should run an action type's routine once the approval commits, issuing no grant", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup({ kind: "action" });
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.approveRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    expect(type.calls).toEqual([{ hook: "runAfterCommit", requestId: request.id, actorId: approvers[0].id }]);
    expect(await grantsFor(h, request.id)).toEqual([]);
  });

  test("should commit nothing when the grant hook refuses inside the approval's transaction", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup();
    const request = await h.seed.request(policy);
    type.grant.applyInTransaction = async () => {
      throw new RuleViolationError({ message: "The requester left the project" });
    };

    // Action
    const approving = h.decisions.approveRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    await expect(approving).rejects.toThrow("The requester left the project");
    const stored = await h.stores.approvalRequestStore.findById(request.id);
    expect([stored?.status, stored?.steps[0].approvals]).toEqual([ApprovalRequestStatus.Pending, []]);
    expect(await grantsFor(h, request.id)).toEqual([]);
    expect(h.events.emittedInTransaction.flatMap(({ events }) => events)).toEqual([]);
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
    expect(type.hooks("prepare")).toHaveLength(1);
  });

  test("should read the request from the primary so a lagging replica can't hide an earlier approval", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const request = await h.seed.request(policy);
    const findById = vi.spyOn(h.stores.approvalRequestStore, "findById");

    // Action
    await h.decisions.approveRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    expect(findById).toHaveBeenCalledWith(request.id, { readFrom: ReadFrom.Primary });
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

  test("should refuse an approval when the request expires while it waits for the lock", async () => {
    // Setup
    let now = NOW;
    const type = new FakeApprovalType();
    type.approvers.filterActiveApprovers = async ({ approvers }) => {
      now = new Date(NOW.getTime() + 2 * HOUR);
      return approvers;
    };
    const h = buildApprovals({ types: [type], now: () => now });
    const approverId = randomUUID();
    const policy = await h.seed.policy({ steps: [step([userApprover(approverId)], 1)] });
    const request = await h.seed.request(policy, { expiresAt: new Date(NOW.getTime() + HOUR) });
    const approver = approvalUser({ orgId: policy.organizationId, id: approverId });

    // Action
    const approved = h.decisions.approveRequest(request.id, {}, approver, ApprovalPolicyType.PamAccess);

    // Assert
    await expect(approved).rejects.toThrow(new RuleViolationError({ message: "Request has expired" }));
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
    expect(await grantsFor(h, request.id)).toHaveLength(0);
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
    expect(
      stored?.steps[0].approvals.map((approval) => [approval.approverUserId, approval.decision, approval.comment])
    ).toEqual([[approvers[0].id, ApprovalRequestApprovalDecision.Rejected, "Not today"]]);
  });

  test("should run the rejection routine and issue no grant", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup({ kind: "action" });
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.rejectRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    expect(type.calls).toEqual([{ hook: "onRejected", requestId: request.id, status: ApprovalRequestStatus.Rejected }]);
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

describe("ApprovalDecisionService review checks", () => {
  const decisions = [
    ["approval", "approveRequest"],
    ["rejection", "rejectRequest"]
  ] as const;

  test.each(decisions)(
    "should refuse the %s of an approver who lost access, recording nothing",
    async (_label, method) => {
      // Setup
      const { h, type, policy, approvers } = await setup();
      const request = await h.seed.request(policy);
      type.approvers.filterActiveApprovers = async () => [];

      // Action
      const decided = h.decisions[method](request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

      // Assert
      await expect(decided).rejects.toThrow(new PermissionDeniedError({ message: "You no longer have access" }));
      const stored = await h.stores.approvalRequestStore.findById(request.id);
      expect([stored?.status, stored?.steps[0].approvals]).toEqual([ApprovalRequestStatus.Pending, []]);
      expect(type.calls).toEqual([]);
      expect(h.events.emitted).toEqual([]);
    }
  );

  test.each(decisions)(
    "should tell an approver their group lost its access when the %s is refused although they hold access themselves",
    async (_label, method) => {
      // Setup
      const type = new FakeApprovalType();
      type.approvers.refusals = { noAccess: "You no longer have access", groupLostAccess: "Your group lost access" };
      type.approvers.filterActiveApprovers = async ({ approvers }) =>
        approvers.filter((approver) => approver.type === ApproverType.User);
      const h = buildApprovals({ types: [type], now: () => NOW });
      const actor = approvalUser({ orgId: randomUUID() });
      const groupId = h.directory.addGroup(actor.orgId, [actor.id]);
      const policy = await h.seed.policy({ organizationId: actor.orgId, steps: [step([groupApprover(groupId)])] });
      const request = await h.seed.request(policy);

      // Action
      const decided = h.decisions[method](request.id, {}, actor, ApprovalPolicyType.PamAccess);

      // Assert
      await expect(decided).rejects.toThrow(new PermissionDeniedError({ message: "Your group lost access" }));
    }
  );

  test.each(decisions)(
    "should refuse the %s of a saved approver the current policy stopped naming, for a type that asks",
    async (_label, method) => {
      // Setup
      const { h, type, policy, approvers } = await setup();
      type.approvers.requireCurrentPolicy = true;
      const request = await h.seed.request(policy);
      policy.edit({ steps: [step([userApprover(randomUUID())])] });
      await h.stores.approvalPolicyStore.save(policy);

      // Action
      const decided = h.decisions[method](request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

      // Assert
      await expect(decided).rejects.toThrow("You no longer have access");
    }
  );

  test.each(decisions)(
    "should say the policy is gone when the %s comes after its deletion, for a type that asks",
    async (_label, method) => {
      // Setup
      const { h, type, policy, approvers } = await setup();
      type.approvers.requireCurrentPolicy = true;
      type.approvers.refusals = { noAccess: "You no longer have access", policyGone: "The policy is gone" };
      const request = await h.seed.request(policy);
      await h.stores.approvalPolicyStore.deleteById(policy.id);

      // Action
      const decided = h.decisions[method](request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

      // Assert
      await expect(decided).rejects.toThrow("The policy is gone");
    }
  );

  test.each(decisions)(
    "should refuse the %s when the approver loses access after the first check but before the lock",
    async (_label, method) => {
      // Setup
      const { h, type, policy, approvers } = await setup();
      const request = await h.seed.request(policy);
      const checks: string[] = [];
      type.approvers.filterActiveApprovers = async ({ tx, approvers: named }) => {
        checks.push(tx ? "under the lock" : "before the lock");
        expect(named).toEqual([userApprover(approvers[0].id)]);
        return tx ? [] : named;
      };

      // Action
      const decided = h.decisions[method](request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

      // Assert
      await expect(decided).rejects.toThrow("You no longer have access");
      expect(checks).toEqual(["before the lock", "under the lock"]);
      const stored = await h.stores.approvalRequestStore.findById(request.id);
      expect([stored?.status, stored?.steps[0].approvals]).toEqual([ApprovalRequestStatus.Pending, []]);
      expect(await grantsFor(h, request.id)).toEqual([]);
      expect(h.events.emittedInTransaction).toEqual([]);
    }
  );

  test.each(decisions)(
    "should refuse the %s from an approver named only on a later step while an earlier step is in progress",
    async (_label, method) => {
      // Setup
      const type = new FakeApprovalType();
      const h = buildApprovals({ types: [type], now: () => NOW });
      const orgId = randomUUID();
      const [first, later] = [approvalUser({ orgId }), approvalUser({ orgId })];
      const policy = await h.seed.policy({
        organizationId: orgId,
        steps: [step([userApprover(first.id)]), step([userApprover(later.id)])]
      });
      const request = await h.seed.request(policy);

      // Action
      const decided = h.decisions[method](request.id, {}, later, ApprovalPolicyType.PamAccess);

      // Assert
      await expect(decided).rejects.toThrow("You are not an eligible approver for this step");
      const stored = await h.stores.approvalRequestStore.findById(request.id);
      expect([stored?.status, stored?.currentStepNumber]).toEqual([ApprovalRequestStatus.Pending, 1]);
    }
  );

  test.each(decisions)(
    "should refuse the %s when another reviewer advanced the step after the access check ran",
    async (_label, method) => {
      // Setup
      const type = new FakeApprovalType();
      const h = buildApprovals({ types: [type], now: () => NOW });
      const orgId = randomUUID();
      const [other, reviewer] = [approvalUser({ orgId }), approvalUser({ orgId })];
      const policy = await h.seed.policy({
        organizationId: orgId,
        steps: [step([userApprover(other.id), userApprover(reviewer.id)]), step([userApprover(reviewer.id)])]
      });
      const request = await h.seed.request(policy);
      h.stores.approvalRequestStore.onceAfterFindById(async () => {
        const concurrent = (await h.stores.approvalRequestStore.findById(request.id))!;
        concurrent.approve(ApproverIdentity.of(other.id, []), null, NOW);
        await h.stores.approvalRequestStore.save(concurrent);
      });

      // Action
      const decided = h.decisions[method](request.id, {}, reviewer, ApprovalPolicyType.PamAccess);

      // Assert
      await expect(decided).rejects.toThrow(
        "This request moved to its next approval step while you were reviewing it. Reload it and try again."
      );
      const stored = await h.stores.approvalRequestStore.findById(request.id);
      expect([stored?.status, stored?.currentStepNumber, stored?.steps[1].approvals]).toEqual([
        ApprovalRequestStatus.Pending,
        2,
        []
      ]);
    }
  );

  test("should refuse the requester's own approval for a type that forbids self-approval", async () => {
    // Setup
    const type = new FakeApprovalType(ApprovalPolicyType.CertCodeSigning);
    type.approvers.selfApproval = { deny: "You cannot approve your own signing request" };
    const h = buildApprovals({ types: [type], now: () => NOW });
    const orgId = randomUUID();
    const requester = approvalUser({ orgId });
    const policy = await h.seed.policy({
      organizationId: orgId,
      type: ApprovalPolicyType.CertCodeSigning,
      steps: [step([userApprover(requester.id)])]
    });
    const request = await h.seed.request(policy, { requesterId: requester.id });

    // Action
    const approved = h.decisions.approveRequest(request.id, {}, requester, ApprovalPolicyType.CertCodeSigning);

    // Assert
    await expect(approved).rejects.toThrow(
      new PermissionDeniedError({ message: "You cannot approve your own signing request" })
    );
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });

  test.each([true, false])(
    "should follow the policy on the requester's own approval when the type leaves it to the policy (allowed=%s)",
    async (allowed) => {
      // Setup
      const type = new FakeApprovalType();
      type.approvers.selfApproval = {
        policySetting: { allows: () => allowed, refusal: "This policy doesn't let you approve your own request" }
      };
      const h = buildApprovals({ types: [type], now: () => NOW });
      const requester = approvalUser({ orgId: randomUUID() });
      const policy = await h.seed.policy({
        organizationId: requester.orgId,
        steps: [step([userApprover(requester.id)])]
      });
      const request = await h.seed.request(policy, { requesterId: requester.id });

      // Action
      const outcome = await h.decisions.approveRequest(request.id, {}, requester, ApprovalPolicyType.PamAccess).then(
        () => "approved",
        (error: Error) => error.message
      );

      // Assert
      expect(outcome).toBe(allowed ? "approved" : "This policy doesn't let you approve your own request");
    }
  );

  test("should expire an overdue request and refuse the rejection", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup();
    const request = await h.seed.request(policy, { expiresAt: new Date(NOW.getTime() - HOUR) });

    // Action
    const rejected = h.decisions.rejectRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    await expect(rejected).rejects.toThrow(new RuleViolationError({ message: "Request has expired" }));
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Expired);
    expect(h.events.emittedInTransaction.flatMap(({ events }) => events.map((event) => event.type))).toEqual([
      "approvals.request.expired"
    ]);
    expect(type.calls).toEqual([]);
  });

  test("should refuse a rejection when the request expires while it waits for the lock", async () => {
    // Setup
    let now = NOW;
    const type = new FakeApprovalType();
    type.approvers.filterActiveApprovers = async ({ approvers }) => {
      now = new Date(NOW.getTime() + 2 * HOUR);
      return approvers;
    };
    const h = buildApprovals({ types: [type], now: () => now });
    const approverId = randomUUID();
    const policy = await h.seed.policy({ steps: [step([userApprover(approverId)], 1)] });
    const request = await h.seed.request(policy, { expiresAt: new Date(NOW.getTime() + HOUR) });
    const approver = approvalUser({ orgId: policy.organizationId, id: approverId });

    // Action
    const rejected = h.decisions.rejectRequest(request.id, {}, approver, ApprovalPolicyType.PamAccess);

    // Assert
    await expect(rejected).rejects.toThrow(new RuleViolationError({ message: "Request has expired" }));
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });

  test("should refuse a decision on a request that is no longer pending", async () => {
    // Setup
    const { h, policy, approvers } = await setup({ approverCount: 2 });
    const request = await h.seed.request(policy);
    await h.decisions.approveRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Action
    const rejected = h.decisions.rejectRequest(request.id, {}, approvers[1], ApprovalPolicyType.PamAccess);

    // Assert
    await expect(rejected).rejects.toThrow(new RuleViolationError({ message: "Request is not pending" }));
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Approved);
  });
});

describe("ApprovalDecisionService step progression", () => {
  test("should ask the next step's approvers once the first step completes, and keep the request pending", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type], now: () => NOW });
    const orgId = randomUUID();
    const [first, second] = [approvalUser({ orgId }), approvalUser({ orgId })];
    const policy = await h.seed.policy({
      organizationId: orgId,
      steps: [step([userApprover(first.id)]), step([userApprover(second.id)])]
    });
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.approveRequest(request.id, {}, first, ApprovalPolicyType.PamAccess);

    // Assert
    const stored = await h.stores.approvalRequestStore.findById(request.id);
    expect([stored?.status, stored?.currentStepNumber]).toEqual([ApprovalRequestStatus.Pending, 2]);
    expect(h.notifier.notifications.map(({ event, approvers }) => [event, approvers])).toEqual([
      [ApprovalNotificationEvent.Requested, [userApprover(second.id)]]
    ]);
    expect(type.calls).toEqual([]);
    expect(await grantsFor(h, request.id)).toEqual([]);
  });

  test("should emit no event when a step completes for a type that does not announce each step", async () => {
    // Setup
    const h = buildApprovals({ types: [new FakeApprovalType()], now: () => NOW });
    const orgId = randomUUID();
    const [first, second] = [approvalUser({ orgId }), approvalUser({ orgId })];
    const policy = await h.seed.policy({
      organizationId: orgId,
      steps: [step([userApprover(first.id)]), step([userApprover(second.id)])]
    });
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.approveRequest(request.id, {}, first, ApprovalPolicyType.PamAccess);

    // Assert
    expect(h.events.emittedInTransaction).toEqual([]);
  });

  test("should announce the request again, in the approval's transaction, when the next step starts for a type that asks", async () => {
    // Setup
    const type = new FakeApprovalType();
    type.messages.announceEachStep = true;
    const h = buildApprovals({ types: [type], now: () => NOW });
    const orgId = randomUUID();
    const [first, second] = [approvalUser({ orgId }), approvalUser({ orgId })];
    const policy = await h.seed.policy({
      organizationId: orgId,
      steps: [step([userApprover(first.id)]), step([userApprover(second.id)])]
    });
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.approveRequest(request.id, {}, first, ApprovalPolicyType.PamAccess);

    // Assert
    expect(h.events.emittedInTransaction.flatMap(({ events }) => events.map((event) => event.type))).toEqual([
      `approvals.request.${ApprovalNotificationEvent.Requested}`
    ]);
  });

  test("should not announce the request again while the current step still needs approvals", async () => {
    // Setup
    const type = new FakeApprovalType();
    type.messages.announceEachStep = true;
    const h = buildApprovals({ types: [type], now: () => NOW });
    const orgId = randomUUID();
    const [first, other, second] = [approvalUser({ orgId }), approvalUser({ orgId }), approvalUser({ orgId })];
    const policy = await h.seed.policy({
      organizationId: orgId,
      steps: [step([userApprover(first.id), userApprover(other.id)], 2), step([userApprover(second.id)])]
    });
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.approveRequest(request.id, {}, first, ApprovalPolicyType.PamAccess);

    // Assert
    expect(h.events.emittedInTransaction).toEqual([]);
  });

  test("should approve the request once the last step's approver approves", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type], now: () => NOW });
    const orgId = randomUUID();
    const [first, second] = [approvalUser({ orgId }), approvalUser({ orgId })];
    const policy = await h.seed.policy({
      organizationId: orgId,
      steps: [step([userApprover(first.id)]), step([userApprover(second.id)])]
    });
    const request = await h.seed.request(policy);
    await h.decisions.approveRequest(request.id, {}, first, ApprovalPolicyType.PamAccess);

    // Action
    await h.decisions.approveRequest(request.id, {}, second, ApprovalPolicyType.PamAccess);

    // Assert
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Approved);
    expect(await grantsFor(h, request.id)).toHaveLength(1);
  });
});

describe("ApprovalDecisionService requester notice", () => {
  const hang = () => new Promise<void>(() => {});

  test("should tell the requester who approved their request", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const request = await h.seed.request(policy);

    // Action
    await h.decisions.approveRequest(request.id, { comment: "ok" }, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    expect(
      h.notifier.notifications.map(({ event, request: noticed, actorId, comment }) => [
        event,
        noticed.status,
        actorId,
        comment
      ])
    ).toEqual([[ApprovalNotificationEvent.Approved, ApprovalRequestStatus.Approved, approvers[0].id, "ok"]]);
  });

  test("should run the approval routine and return while the requester's notice never settles", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup({ kind: "action" });
    const request = await h.seed.request(policy);
    h.notifier.notify = hang;

    // Action
    const { request: approved } = await h.decisions.approveRequest(
      request.id,
      {},
      approvers[0],
      ApprovalPolicyType.PamAccess
    );

    // Assert
    expect(approved.status).toBe(ApprovalRequestStatus.Approved);
    expect(type.hooks("runAfterCommit")).toHaveLength(1);
  });

  test("should tell the requester their request was approved when the approval routine fails", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup({ kind: "action" });
    const request = await h.seed.request(policy);
    type.action.runAfterCommit = async () => {
      throw new Error("connection terminated");
    };

    // Action
    const approved = h.decisions.approveRequest(request.id, {}, approvers[0], ApprovalPolicyType.PamAccess);

    // Assert
    await expect(approved).rejects.toThrow("connection terminated");
    expect(h.notifier.eventsFor(request.id)).toEqual([ApprovalNotificationEvent.Approved]);
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Approved);
  });

  test("should run the rejection routine and return while the requester's notice never settles", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup({ kind: "action" });
    const request = await h.seed.request(policy);
    h.notifier.notify = hang;

    // Action
    const { request: rejected } = await h.decisions.rejectRequest(
      request.id,
      {},
      approvers[0],
      ApprovalPolicyType.PamAccess
    );

    // Assert
    expect(rejected.status).toBe(ApprovalRequestStatus.Rejected);
    expect(type.hooks("onRejected")).toHaveLength(1);
  });

  test("should tell the requester their request was rejected when the rejection routine fails", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup({ kind: "action" });
    const request = await h.seed.request(policy);
    type.action.onRejected = async () => {
      throw new Error("connection terminated");
    };

    // Action
    const rejected = h.decisions.rejectRequest(
      request.id,
      { comment: "No" },
      approvers[0],
      ApprovalPolicyType.PamAccess
    );

    // Assert
    await expect(rejected).rejects.toThrow("connection terminated");
    expect(h.notifier.notifications.map(({ event, actorId, comment }) => [event, actorId, comment])).toEqual([
      [ApprovalNotificationEvent.Rejected, approvers[0].id, "No"]
    ]);
  });
});

describe("ApprovalDecisionService break-glass", () => {
  const setupBreakGlass = async ({ enforcementLevel = EnforcementLevel.Soft } = {}) => {
    const type = new FakeApprovalType();
    type.features.breakGlass = { isEligible: async ({ policy }) => policy.enforcementLevel === EnforcementLevel.Soft };
    const h = buildApprovals({ types: [type], now: () => NOW });
    const orgId = randomUUID();
    const [requester, first, second] = [approvalUser({ orgId }), approvalUser({ orgId }), approvalUser({ orgId })];
    const policy = await h.seed.policy({
      organizationId: orgId,
      enforcementLevel,
      steps: [step([userApprover(first.id)]), step([userApprover(second.id), userApprover(first.id)])]
    });
    const request = await h.seed.request(policy, { requesterId: requester.id });
    return { h, type, policy, request, requester, approvers: [first, second] };
  };

  test("should commit no bypass when the grant hook refuses inside its transaction", async () => {
    // Setup
    const { h, type, request, requester } = await setupBreakGlass();
    type.grant.applyInTransaction = async () => {
      throw new RuleViolationError({ message: "The requester left the project" });
    };

    // Action
    const bypassing = h.decisions.approveRequest(
      request.id,
      { bypassReason: "Production is down" },
      requester,
      ApprovalPolicyType.PamAccess
    );

    // Assert
    await expect(bypassing).rejects.toThrow("The requester left the project");
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
    expect(await grantsFor(h, request.id)).toEqual([]);
  });

  test("should approve the requester's bypass with a break-glass grant and tell every approver", async () => {
    // Setup
    const { h, type, request, requester, approvers } = await setupBreakGlass();

    // Action
    const result = await h.decisions.approveRequest(
      request.id,
      { bypassReason: "  Production is down  " },
      requester,
      ApprovalPolicyType.PamAccess
    );

    // Assert
    const [grant] = await grantsFor(h, request.id);
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Approved);
    expect([grant.isBreakGlass, grant.bypassReason]).toEqual([true, "Production is down"]);
    expect(result.bypassMetadata).toEqual({ grantId: grant.id, bypassReason: "Production is down", approverCount: 2 });
    expect(type.hooks("prepare")).toEqual([
      { hook: "prepare", requestId: request.id, bypassReason: "Production is down" }
    ]);
    expect(h.events.emittedInTransaction.flatMap(({ events }) => events.map((event) => event.type))).toEqual([
      "approvals.request.bypassed"
    ]);
    const [notice] = h.notifier.notifications;
    expect([notice.event, notice.actorId, notice.bypassReason]).toEqual([
      ApprovalNotificationEvent.Bypassed,
      requester.id,
      "Production is down"
    ]);
    expect(notice.approvers).toEqual(
      expect.arrayContaining([userApprover(approvers[0].id), userApprover(approvers[1].id)])
    );
  });

  test("should refuse a bypass reason shorter than ten characters", async () => {
    // Setup
    const { h, request, requester } = await setupBreakGlass();

    // Action
    const approved = h.decisions.approveRequest(
      request.id,
      { bypassReason: " urgent  " },
      requester,
      ApprovalPolicyType.PamAccess
    );

    // Assert
    await expect(approved).rejects.toThrow(
      new RuleViolationError({ message: "A bypass reason of at least 10 characters is required to bypass approvals" })
    );
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
    expect(await grantsFor(h, request.id)).toEqual([]);
  });

  test("should refuse a bypass by anyone but the requester, approvers included", async () => {
    // Setup
    const { h, request, approvers } = await setupBreakGlass();

    // Action
    const approved = h.decisions.approveRequest(
      request.id,
      { bypassReason: "Production is down" },
      approvers[0],
      ApprovalPolicyType.PamAccess
    );

    // Assert
    await expect(approved).rejects.toThrow(
      new PermissionDeniedError({ message: "You are not permitted to bypass approval on this request" })
    );
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });

  test("should refuse a bypass the type does not allow on the policy", async () => {
    // Setup
    const { h, request, requester } = await setupBreakGlass({ enforcementLevel: EnforcementLevel.Hard });

    // Action
    const approved = h.decisions.approveRequest(
      request.id,
      { bypassReason: "Production is down" },
      requester,
      ApprovalPolicyType.PamAccess
    );

    // Assert
    await expect(approved).rejects.toThrow("You are not permitted to bypass approval on this request");
    expect(await grantsFor(h, request.id)).toEqual([]);
  });

  test("should refuse a bypass for a type without break-glass", async () => {
    // Setup
    const { h, policy } = await setup();
    const requester = approvalUser({ orgId: policy.organizationId });
    const request = await h.seed.request(policy, { requesterId: requester.id });

    // Action
    const approved = h.decisions.approveRequest(
      request.id,
      { bypassReason: "Production is down" },
      requester,
      ApprovalPolicyType.PamAccess
    );

    // Assert
    await expect(approved).rejects.toThrow(
      new RuleViolationError({ message: "Bypassing approval is not supported for pam-access requests" })
    );
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });
});
