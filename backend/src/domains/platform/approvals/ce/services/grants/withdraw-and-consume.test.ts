import { RuleViolationError } from "@app/domains/lib/errors";

import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApproverType
} from "../../models/enums";
import { buildApprovals } from "../../testing/build-approvals";
import { FakeApprovalType } from "../../testing/fake-approval-type";

const setup = async (type = new FakeApprovalType()) => {
  const h = buildApprovals({ types: [type] });
  const policy = await h.seed.policy();
  const request = await h.seed.request(policy);
  return { h, type, policy, request };
};

describe("ApprovalGrantService.withdrawRequest", () => {
  test("should cancel the request and revoke its active grants, ending their access with it", async () => {
    // Setup
    const { h, type, request } = await setup();
    const grant = await h.seed.grant(request);

    // Action
    const { request: withdrawn } = await h.grants.withdrawRequest(request.id, {
      policyType: ApprovalPolicyType.PamAccess,
      actorId: "identity-1",
      revokedByUserId: null
    });

    // Assert
    const stored = (await h.stores.approvalGrantStore.findById(grant.id))!.toJSON();
    expect(withdrawn.status).toBe(ApprovalRequestStatus.Cancelled);
    expect([stored.status, stored.revokedByUserId]).toEqual([ApprovalRequestGrantStatus.Revoked, null]);
    expect(type.hooks("revokeInTransaction")).toHaveLength(1);
  });

  test("should emit the closure of a withdrawn pending request in its transaction", async () => {
    // Setup
    const { h, request } = await setup();

    // Action
    await h.grants.withdrawRequest(request.id, {
      policyType: ApprovalPolicyType.PamAccess,
      actorId: "identity-1",
      revokedByUserId: null
    });

    // Assert
    expect(
      h.events.emittedInTransaction.flatMap(({ events }) =>
        events.map((event) => [event.type, (event.data as { requestId: string }).requestId])
      )
    ).toEqual([["approvals.request.cancelled", request.id]]);
  });

  test("should change nothing when the type refuses the withdrawal", async () => {
    // Setup
    const type = new FakeApprovalType();
    type.requests.assertCanWithdraw = () => {
      throw new RuleViolationError({ message: "Nothing left to revoke" });
    };
    const { h, request } = await setup(type);
    const grant = await h.seed.grant(request);

    // Action
    const withdrawn = h.grants.withdrawRequest(request.id, {
      policyType: ApprovalPolicyType.PamAccess,
      actorId: "user-1",
      revokedByUserId: "user-1"
    });

    // Assert
    await expect(withdrawn).rejects.toThrow("Nothing left to revoke");
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
    expect((await h.stores.approvalGrantStore.findById(grant.id))?.status).toBe(ApprovalRequestGrantStatus.Active);
  });

  test("should refuse a request of another type as not found", async () => {
    // Setup
    const h = buildApprovals({
      types: [new FakeApprovalType(), new FakeApprovalType(ApprovalPolicyType.CertCodeSigning)]
    });
    const request = await h.seed.request(await h.seed.policy());

    // Action
    const withdrawn = h.grants.withdrawRequest(request.id, {
      policyType: ApprovalPolicyType.CertCodeSigning,
      actorId: "user-1",
      revokedByUserId: "user-1"
    });

    // Assert
    await expect(withdrawn).rejects.toThrow("Request not found");
  });
});

describe("ApprovalGrantService.within(tx)", () => {
  test("should list the grantee's active grants, lock one, and expire it once", async () => {
    // Setup
    const { h, request } = await setup();
    const grant = await h.seed.grant(request);
    const grantee = { id: request.requester.userId!, isMachineIdentity: false };

    // Action
    const result = await h.memory.transactionRunner.run(async ({ tx }) => {
      const grants = h.grants.within(tx);
      const active = await grants.listActive({
        type: ApprovalPolicyType.PamAccess,
        projectId: request.projectId,
        grantee
      });
      const locked = await grants.lockActive(grant.id);
      await grants.expire(grant.id);
      await grants.expire(grant.id);
      return { active, locked, lockedAfter: await grants.lockActive(grant.id) };
    });

    // Assert
    expect(result.active.map((candidate) => candidate.id)).toEqual([grant.id]);
    expect(result.locked?.id).toBe(grant.id);
    expect(result.lockedAfter).toBeNull();
    expect((await h.stores.approvalGrantStore.findById(grant.id))?.status).toBe(ApprovalRequestGrantStatus.Expired);
  });
});

describe("ApprovalRequestService.preApprove", () => {
  test("should open an approved request with no steps and its grant, without marking it auto-approved or notifying", async () => {
    // Setup
    const { h, policy } = await setup();

    // Action
    const { request, grant } = await h.requests.preApprove({
      projectId: policy.projectId,
      organizationId: policy.organizationId,
      policy: { id: policy.id, type: policy.type, scopeType: policy.scopeType, scopeId: policy.scopeId },
      requestData: { signerId: "signer-1" },
      requesterUserId: "grantee-1",
      requesterName: "Grace",
      requesterEmail: "grace@example.com",
      grant: { attributes: { maxSignings: 3 }, expiresAt: null }
    });

    // Assert
    expect([request.status, request.steps.length, request.autoApprovedAt]).toEqual([
      ApprovalRequestStatus.Approved,
      0,
      null
    ]);
    expect(h.events.emitted).toEqual([]);
    expect([grant.requestId, grant.granteeUserId, grant.status]).toEqual([
      request.id,
      "grantee-1",
      ApprovalRequestGrantStatus.Active
    ]);
  });
});

describe("scope policies and purge", () => {
  test("should create a scope policy, replace its rules, and purge the scope keeping grants", async () => {
    // Setup
    const { h, policy: seeded } = await setup();
    const scope = { projectId: seeded.projectId, organizationId: seeded.organizationId };

    // Action
    const created = await h.memory.transactionRunner.run(({ tx }) =>
      h.policies.within(tx).createScopePolicy({
        ...scope,
        type: ApprovalPolicyType.PamAccess,
        name: "signer:s1",
        scopeType: ApprovalPolicyScope.Signer,
        scopeId: "s1",
        conditions: {},
        constraints: {},
        steps: []
      })
    );
    await h.memory.transactionRunner.run(({ tx }) =>
      h.policies.within(tx).changePolicy(created.id, {
        steps: [
          {
            name: null,
            requiredApprovals: 1,
            notifyApprovers: false,
            approvers: [{ type: ApproverType.User, id: "u1" }]
          }
        ],
        constraints: { maxSignings: 2 }
      })
    );
    const policy = (await h.stores.approvalPolicyStore.findById(created.id))!;
    const request = await h.seed.request(policy);
    const grant = await h.seed.grant(request);
    await h.memory.transactionRunner.run(({ tx }) =>
      h.lifecycle.within(tx).purgeScope(ApprovalPolicyType.PamAccess, ApprovalPolicyScope.Signer, "s1")
    );

    // Assert
    expect(policy.steps).toHaveLength(1);
    expect(await h.stores.approvalPolicyStore.findById(created.id)).toBeNull();
    expect(await h.stores.approvalRequestStore.findById(request.id)).toBeNull();
    expect((await h.stores.approvalGrantStore.findById(grant.id))?.requestId).toBeNull();
  });
});
