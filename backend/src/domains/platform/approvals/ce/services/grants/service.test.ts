import { randomUUID } from "node:crypto";

import { PermissionDeniedError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";

import { ApprovalGrant } from "../../models/approval-grant";
import { ApprovalPolicyScope, ApprovalPolicyType, ApprovalRequestGrantStatus } from "../../models/enums";
import { approvalUser } from "../../testing/approval-actor-fixture";
import { buildApprovals } from "../../testing/build-approvals";
import { fakeApprovalScope, FakeApprovalType } from "../../testing/fake-approval-type";

const setup = async (type = new FakeApprovalType()) => {
  const h = buildApprovals({ types: [type] });
  const policy = await h.seed.policy();
  const request = await h.seed.request(policy);
  const grant = await h.seed.grant(request);
  const actor = approvalUser({ orgId: policy.organizationId });
  return { h, type, grant, actor };
};

describe("ApprovalGrantService.revokeGrant", () => {
  test("should revoke an active grant with the actor and reason", async () => {
    // Setup
    const { h, grant, actor } = await setup();

    // Action
    await h.grants.revokeGrant(grant.id, { revocationReason: "Rotated" }, actor, ApprovalPolicyType.PamAccess);

    // Assert
    const stored = (await h.stores.approvalGrantStore.findById(grant.id))!.toJSON();
    expect([stored.status, stored.revokedByUserId, stored.revocationReason]).toEqual([
      ApprovalRequestGrantStatus.Revoked,
      actor.id,
      "Rotated"
    ]);
  });

  test("should refuse a type whose grants another product manages", async () => {
    // Setup
    const type = new FakeApprovalType();
    type.requests.managedElsewhere = {
      cancelMessage: "Cancel it there",
      revokeMessage: "Revoke this access from the account page"
    };
    const { h, grant, actor } = await setup(type);

    // Action
    const revoked = h.grants.revokeGrant(grant.id, {}, actor, ApprovalPolicyType.PamAccess);

    // Assert
    await expect(revoked).rejects.toThrow(
      new RuleViolationError({ message: "Revoke this access from the account page" })
    );
    expect((await h.stores.approvalGrantStore.findById(grant.id))?.status).toBe(ApprovalRequestGrantStatus.Active);
  });

  test("should refuse a revocation another writer completed after the read", async () => {
    // Setup
    const { h, type, grant, actor } = await setup();
    h.stores.approvalGrantStore.onceAfterFindById(async () => {
      const concurrent = (await h.stores.approvalGrantStore.findById(grant.id))!;
      concurrent.revoke(randomUUID(), "First");
      await h.stores.approvalGrantStore.save(concurrent);
    });

    // Action
    const revoked = h.grants.revokeGrant(grant.id, { revocationReason: "Second" }, actor, ApprovalPolicyType.PamAccess);

    // Assert
    await expect(revoked).rejects.toThrow(new StateConflictError({ message: "Grant is not active" }));
    expect((await h.stores.approvalGrantStore.findById(grant.id))?.toJSON().revocationReason).toBe("First");
    expect(type.hooks("revokeInTransaction")).toEqual([]);
  });

  test("should refuse a grant that was already revoked", async () => {
    // Setup
    const { h, type, grant, actor } = await setup();
    await h.grants.revokeGrant(grant.id, { revocationReason: "First" }, actor, ApprovalPolicyType.PamAccess);

    // Action
    const revoked = h.grants.revokeGrant(grant.id, { revocationReason: "Second" }, actor, ApprovalPolicyType.PamAccess);

    // Assert
    await expect(revoked).rejects.toThrow(new RuleViolationError({ message: "Grant is not active" }));
    expect((await h.stores.approvalGrantStore.findById(grant.id))?.toJSON().revocationReason).toBe("First");
    expect(type.revokedGrants()).toHaveLength(1);
  });

  test("should end the grant's access with the revocation, then send its signals", async () => {
    // Setup
    const { h, type, grant, actor } = await setup();

    // Action
    await h.grants.revokeGrant(grant.id, { revocationReason: "Done" }, actor, ApprovalPolicyType.PamAccess);

    // Assert
    expect(type.revokedGrants()).toMatchObject([
      {
        actorId: actor.id,
        grant: { id: grant.id, status: ApprovalRequestGrantStatus.Revoked, revocationReason: "Done" }
      }
    ]);
    expect(type.hooks("revokeSignals")).toEqual([{ hook: "revokeSignals", grantId: grant.id }]);
  });

  test("should keep the grant active and send nothing when its access can't be ended", async () => {
    // Setup
    const { h, type, grant, actor } = await setup();
    type.grant.revokeInTransaction = async () => {
      throw new Error("sessions not terminated");
    };

    // Action
    const revoked = h.grants.revokeGrant(grant.id, {}, actor, ApprovalPolicyType.PamAccess);

    // Assert
    await expect(revoked).rejects.toThrow("sessions not terminated");
    expect((await h.stores.approvalGrantStore.findById(grant.id))?.status).toBe(ApprovalRequestGrantStatus.Active);
    expect(type.hooks("revokeSignals")).toEqual([]);
  });

  test("should refuse a grant of another type", async () => {
    // Setup
    const h = buildApprovals({ types: [new FakeApprovalType(), new FakeApprovalType(ApprovalPolicyType.CertRequest)] });
    const policy = await h.seed.policy();
    const grant = await h.seed.grant(await h.seed.request(policy));

    // Action
    const revoked = h.grants.revokeGrant(
      grant.id,
      {},
      approvalUser({ orgId: policy.organizationId }),
      ApprovalPolicyType.CertRequest
    );

    // Assert
    await expect(revoked).rejects.toThrow("Grant type mismatch: expected cert-request, got pam-access");
  });
});

describe("ApprovalGrantService reads", () => {
  const NOW = new Date("2026-12-17T10:00:00Z");

  test("should report an active grant past its expiry as expired before the cleanup marks it", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type], now: () => NOW });
    const scopeId = randomUUID();
    const policy = await h.seed.policy({ scopeType: ApprovalPolicyScope.PamFolder, scopeId });
    type.scopes = [fakeApprovalScope(ApprovalPolicyScope.PamFolder, policy.projectId)];
    const request = await h.seed.request(policy);
    const grant = await h.stores.approvalGrantStore.create(
      ApprovalGrant.issue({ attributes: request.payload, expiresAt: new Date(NOW.getTime() - 60_000) }, request)
    );
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const { grant: fetched } = await h.grants.getGrantById(grant.id, actor);
    const { grants: listed } = await h.grants.listGrants(
      ApprovalPolicyType.PamAccess,
      ApprovalPolicyScope.PamFolder,
      scopeId,
      actor
    );

    // Assert
    expect(fetched.status).toBe(ApprovalRequestGrantStatus.Expired);
    expect(listed.map((row) => [row.id, row.status])).toEqual([[grant.id, ApprovalRequestGrantStatus.Expired]]);
    expect((await h.stores.approvalGrantStore.findById(grant.id))?.status).toBe(ApprovalRequestGrantStatus.Active);
  });

  test("should refuse a reader the grant's scope says can't read it", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy({ scopeType: ApprovalPolicyScope.PamFolder, scopeId: randomUUID() });
    type.scopes = [
      fakeApprovalScope(ApprovalPolicyScope.PamFolder, policy.projectId, { canReadGrants: async () => false })
    ];
    const grant = await h.seed.grant(await h.seed.request(policy));
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const fetched = h.grants.getGrantById(grant.id, actor);

    // Assert
    await expect(fetched).rejects.toThrow(new PermissionDeniedError({ message: "User has insufficient privileges" }));
  });
});
