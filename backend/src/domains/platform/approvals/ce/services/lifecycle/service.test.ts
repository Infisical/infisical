import { randomUUID } from "node:crypto";

import { ApprovalGrant } from "../../models/approval-grant";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus
} from "../../models/enums";
import { approvalUser } from "../../testing/approval-actor-fixture";
import { step, userApprover } from "../../testing/approvals-fixture";
import { buildApprovals } from "../../testing/build-approvals";
import { FakeApprovalType } from "../../testing/fake-approval-type";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const NOW = new Date("2026-12-17T10:00:00Z");
const HOUR = 60 * 60 * 1000;
const PAST = new Date(NOW.getTime() - HOUR);
const FUTURE = new Date(NOW.getTime() + HOUR);

describe("ApprovalLifecycleService.expireOverdueRequests", () => {
  test("should expire only pending requests past their expiry", async () => {
    // Setup
    const h = buildApprovals({ now: () => NOW });
    const policy = await h.seed.policy();
    const overdue = await h.seed.request(policy, { expiresAt: PAST });
    const current = await h.seed.request(policy, { expiresAt: FUTURE });
    const open = await h.seed.request(policy);

    // Action
    const count = await h.lifecycle.expireOverdueRequests();

    // Assert
    const statuses = (await h.stores.approvalRequestStore.listByIds([overdue.id, current.id, open.id])).map(
      (request) => [request.id, request.status]
    );
    expect(count).toBe(1);
    expect(statuses).toEqual(
      expect.arrayContaining([
        [overdue.id, ApprovalRequestStatus.Expired],
        [current.id, ApprovalRequestStatus.Pending],
        [open.id, ApprovalRequestStatus.Pending]
      ])
    );
  });

  test("should expire in batches of 500 and emit each batch's closures in its own transaction", async () => {
    // Setup
    const h = buildApprovals({ now: () => NOW });
    const policy = await h.seed.policy();
    for (let i = 0; i < 501; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await h.seed.request(policy, { expiresAt: PAST });
    }

    // Action
    const count = await h.lifecycle.expireOverdueRequests();

    // Assert
    expect(count).toBe(501);
    expect(h.events.emittedInTransaction.map(({ events }) => events.length)).toEqual([500, 1]);
    expect(new Set(h.events.emitted.map((event) => event.type))).toEqual(new Set(["approvals.request.expired"]));
  });

  test("should return zero and emit nothing when no request is overdue", async () => {
    // Setup
    const h = buildApprovals({ now: () => NOW });
    await h.seed.request(await h.seed.policy(), { expiresAt: FUTURE });

    // Action
    const count = await h.lifecycle.expireOverdueRequests();

    // Assert
    expect(count).toBe(0);
    expect(h.events.emitted).toEqual([]);
  });
});

describe("ApprovalLifecycleService.expireOverdueRequests when its closures can't be written", () => {
  test("should fail and leave the requests pending, so the next run retries both", async () => {
    // Setup
    const h = buildApprovals({ now: () => NOW });
    const overdue = await h.seed.request(await h.seed.policy(), { expiresAt: PAST });
    h.events.within = () => ({
      emit: async () => {
        throw new Error("outbox unavailable");
      }
    });

    // Action
    const expired = h.lifecycle.expireOverdueRequests();

    // Assert
    await expect(expired).rejects.toThrow("outbox unavailable");
    expect((await h.stores.approvalRequestStore.findById(overdue.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });
});

describe("ApprovalLifecycleService.expireOverdueGrants", () => {
  test("should mark only active grants past their expiry as expired", async () => {
    // Setup
    const h = buildApprovals({ now: () => NOW });
    const policy = await h.seed.policy();
    const issue = async (expiresAt: Date | null) => {
      const request = await h.seed.request(policy);
      return h.stores.approvalGrantStore.create(ApprovalGrant.issue({ attributes: {}, expiresAt }, request));
    };
    const [overdue, current, unbounded] = await Promise.all([issue(PAST), issue(FUTURE), issue(null)]);
    const revoked = await issue(PAST);
    revoked.revoke("admin", "Rotated", NOW);
    await h.stores.approvalGrantStore.save(revoked);

    // Action
    const count = await h.lifecycle.expireOverdueGrants();

    // Assert
    const statuses = await Promise.all(
      [overdue, current, unbounded, revoked].map(
        async (grant) => (await h.stores.approvalGrantStore.findById(grant.id))?.status
      )
    );
    expect(count).toBe(1);
    expect(statuses).toEqual([
      ApprovalRequestGrantStatus.Expired,
      ApprovalRequestGrantStatus.Active,
      ApprovalRequestGrantStatus.Active,
      ApprovalRequestGrantStatus.Revoked
    ]);
  });
});

describe("ApprovalLifecycleService.within(tx).reapScope", () => {
  test("should delete the scope's policy and cancel only its pending requests, leaving grants, emitting the closures in the transaction", async () => {
    // Setup
    const h = buildApprovals({ now: () => NOW });
    const folderId = randomUUID();
    const scope = { scopeType: ApprovalPolicyScope.PamFolder, scopeId: folderId };
    const policy = await h.seed.policy(scope);
    const elsewhere = await h.seed.policy({ ...scope, scopeId: randomUUID() });
    const pending = [await h.seed.request(policy), await h.seed.request(policy)];
    const withdrawn = await h.seed.request(policy);
    withdrawn.cancel();
    await h.stores.approvalRequestStore.save(withdrawn);
    const otherScope = await h.seed.request(elsewhere);
    const grant = await h.seed.grant(pending[0]);

    // Action
    await h.memory.transactionRunner.run(({ tx }) =>
      h.lifecycle.within(tx).reapScope(ApprovalPolicyType.PamAccess, scope.scopeType, folderId)
    );

    // Assert
    const statusOf = async (id: string) => (await h.stores.approvalRequestStore.findById(id))?.status;
    expect(await h.stores.approvalPolicyStore.listByIds([policy.id, elsewhere.id])).toEqual([
      expect.objectContaining({ id: elsewhere.id })
    ]);
    expect(await Promise.all([...pending, withdrawn, otherScope].map((request) => statusOf(request.id)))).toEqual([
      ApprovalRequestStatus.Cancelled,
      ApprovalRequestStatus.Cancelled,
      ApprovalRequestStatus.Cancelled,
      ApprovalRequestStatus.Pending
    ]);
    expect((await h.stores.approvalGrantStore.findById(grant.id))?.status).toBe(ApprovalRequestGrantStatus.Active);
    const closures = h.events.emittedInTransaction.flatMap(({ events }) => events);
    expect(closures.map((event) => event.type)).toEqual(["approvals.request.cancelled", "approvals.request.cancelled"]);
    expect(closures.map((event) => (event.data as { requestId: string }).requestId).sort()).toEqual(
      pending.map((request) => request.id).sort()
    );
  });
});

describe("ApprovalLifecycleService.within(tx).revokeGrantsOfDeletedPrivileges", () => {
  test("should revoke the named grants still active, in the caller's transaction", async () => {
    // Setup
    const h = buildApprovals({ now: () => NOW });
    const policy = await h.seed.policy();
    const [granted, alreadyRevoked, untouched] = await Promise.all([
      h.seed.grant(await h.seed.request(policy)),
      h.seed.grant(await h.seed.request(policy)),
      h.seed.grant(await h.seed.request(policy))
    ]);
    alreadyRevoked.revoke(null, null, new Date("2026-01-01T00:00:00Z"));
    await h.stores.approvalGrantStore.save(alreadyRevoked);

    // Action
    await h.memory.transactionRunner.run(({ tx }) =>
      h.lifecycle.within(tx).revokeGrantsOfDeletedPrivileges([granted.id, alreadyRevoked.id])
    );

    // Assert
    const stored = await Promise.all(
      [granted, alreadyRevoked, untouched].map((grant) => h.stores.approvalGrantStore.findById(grant.id))
    );
    expect(stored.map((grant) => grant?.status)).toEqual([
      ApprovalRequestGrantStatus.Revoked,
      ApprovalRequestGrantStatus.Revoked,
      ApprovalRequestGrantStatus.Active
    ]);
    expect(stored[1]?.toJSON().revokedAt).toEqual(new Date("2026-01-01T00:00:00Z"));
  });

  test("should revoke nothing when the caller's transaction rolls back", async () => {
    // Setup
    const h = buildApprovals({ now: () => NOW });
    const grant = await h.seed.grant(await h.seed.request(await h.seed.policy()));

    // Action
    const deleting = h.memory.transactionRunner.run(async ({ tx }) => {
      await h.lifecycle.within(tx).revokeGrantsOfDeletedPrivileges([grant.id]);
      throw new Error("privilege delete failed");
    });

    // Assert
    await expect(deleting).rejects.toThrow("privilege delete failed");
    expect((await h.stores.approvalGrantStore.findById(grant.id))?.status).toBe(ApprovalRequestGrantStatus.Active);
  });
});

describe("ApprovalLifecycleService.within(tx).reapSubject", () => {
  const reap = async (h: ReturnType<typeof buildApprovals>, projectId: string, resourceId: string) =>
    h.memory.transactionRunner.run(({ tx }) =>
      h.lifecycle.within(tx).reapSubject(ApprovalPolicyType.PamAccess, {
        projectId,
        inputs: { resourceId },
        actorId: "actor-1",
        reason: "Account deleted"
      })
    );

  test("should cancel the subject's pending requests and revoke its active grants", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy();
    const pending = await h.seed.request(policy, { payload: { resourceId: "db-1" } });
    const other = await h.seed.request(policy, { payload: { resourceId: "db-2" } });
    const grant = await h.seed.grant(await h.seed.request(policy, { payload: { resourceId: "db-1" } }));

    // Action
    await reap(h, policy.projectId, "db-1");

    // Assert
    const [reaped, untouched] = await h.stores.approvalRequestStore.listByIds([pending.id, other.id]);
    expect([reaped.status, untouched.status]).toEqual([ApprovalRequestStatus.Cancelled, ApprovalRequestStatus.Pending]);
    expect((await h.stores.approvalGrantStore.findById(grant.id))?.toJSON()).toEqual(
      expect.objectContaining({
        status: ApprovalRequestGrantStatus.Revoked,
        revokedByUserId: "actor-1",
        revocationReason: "Account deleted"
      })
    );
  });

  test("should emit a cancellation in the caller's transaction for each pending request, leaving decided ones alone", async () => {
    // Setup
    const h = buildApprovals();
    const approverId = randomUUID();
    const policy = await h.seed.policy({ steps: [step([userApprover(approverId)])] });
    const pending = await h.seed.request(policy, { payload: { resourceId: "db-1" } });
    const decided = await h.seed.request(policy, { payload: { resourceId: "db-1" } });
    await h.decisions.rejectRequest(
      decided.id,
      {},
      approvalUser({ orgId: policy.organizationId, id: approverId }),
      ApprovalPolicyType.PamAccess
    );
    h.events.emittedInTransaction = [];

    // Action
    await reap(h, policy.projectId, "db-1");

    // Assert
    const [reaped, untouched] = await h.stores.approvalRequestStore.listByIds([pending.id, decided.id]);
    expect([reaped.status, untouched.status]).toEqual([
      ApprovalRequestStatus.Cancelled,
      ApprovalRequestStatus.Rejected
    ]);
    expect(h.events.emittedInTransaction.map(({ events }) => events.map((event) => [event.type, event.data]))).toEqual([
      [["approvals.request.cancelled", { requestId: pending.id }]]
    ]);
  });

  test("should end the grants' access in the transaction and leave the signals to the caller", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy();
    const grant = await h.seed.grant(await h.seed.request(policy, { payload: { resourceId: "db-1" } }));
    await h.seed.grant(await h.seed.request(policy, { payload: { resourceId: "db-2" } }));
    const sendSignals = await reap(h, policy.projectId, "db-1");
    const signalsBeforeCommit = type.hooks("revokeSignals").length;

    // Action
    sendSignals();

    // Assert
    expect(signalsBeforeCommit).toBe(0);
    expect(type.hooks("revokeSignals")).toEqual([{ hook: "revokeSignals", grantId: grant.id }]);
    expect(type.revokedGrants().map((call) => [call.actorId, call.grant.id, call.grant.status])).toEqual([
      ["actor-1", grant.id, ApprovalRequestGrantStatus.Revoked]
    ]);
  });

  test("should roll back with the caller's transaction", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy();
    const pending = await h.seed.request(policy, { payload: { resourceId: "db-1" } });

    // Action
    const run = h.memory.transactionRunner.run(async ({ tx }) => {
      await h.lifecycle.within(tx).reapSubject(ApprovalPolicyType.PamAccess, {
        projectId: policy.projectId,
        inputs: { resourceId: "db-1" },
        actorId: "actor-1",
        reason: "Account deleted"
      });
      throw new Error("caller failed");
    });

    // Assert
    await expect(run).rejects.toThrow("caller failed");
    expect((await h.stores.approvalRequestStore.findById(pending.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });
});

describe("ApprovalLifecycleService.notifyApprovedActionFailed", () => {
  test("should tell the request's approvers why the approved action failed", async () => {
    // Setup
    const h = buildApprovals();
    const approverId = randomUUID();
    const policy = await h.seed.policy({ steps: [step([userApprover(approverId)])] });
    const request = await h.seed.request(policy);

    // Action
    await h.lifecycle.notifyApprovedActionFailed({ id: request.id, type: request.type }, "CA unreachable");

    // Assert
    expect(h.notifier.notifications.map((notice) => [notice.event, notice.approvers, notice.failureReason])).toEqual([
      [ApprovalNotificationEvent.ApprovedActionFailed, [userApprover(approverId)], "CA unreachable"]
    ]);
  });

  test("should tell the approvers of every step", async () => {
    // Setup
    const h = buildApprovals();
    const [first, second] = [randomUUID(), randomUUID()];
    const policy = await h.seed.policy({ steps: [step([userApprover(first)]), step([userApprover(second)])] });
    const request = await h.seed.request(policy);

    // Action
    await h.lifecycle.notifyApprovedActionFailed({ id: request.id, type: request.type }, "CA unreachable");

    // Assert
    expect(h.notifier.notifications.map((notice) => notice.approvers)).toEqual([
      [userApprover(first), userApprover(second)]
    ]);
  });

  test("should swallow a delivery failure", async () => {
    // Setup
    const h = buildApprovals();
    const request = await h.seed.request(await h.seed.policy());
    h.notifier.failWith = new Error("SMTP down");

    // Action
    const notified = h.lifecycle.notifyApprovedActionFailed({ id: request.id, type: request.type }, "CA unreachable");

    // Assert
    await expect(notified).resolves.toBeUndefined();
  });

  test("should do nothing for a request that no longer exists", async () => {
    // Setup
    const h = buildApprovals();

    // Action
    await h.lifecycle.notifyApprovedActionFailed({ id: randomUUID(), type: ApprovalPolicyType.PamAccess }, "Gone");

    // Assert
    expect(h.notifier.notifications).toEqual([]);
  });
});

describe("ApprovalLifecycleService.within(tx).purgeScopeOfAllTypes", () => {
  test("should delete the scope's policies and requests of every type, closing nothing", async () => {
    // Setup
    const h = buildApprovals({ now: () => NOW });
    const scope = { scopeType: ApprovalPolicyScope.PkiApplication, scopeId: randomUUID() };
    const revocation = await h.seed.policy({ type: ApprovalPolicyType.CertRevocation, ...scope });
    const issuance = await h.seed.policy({ type: ApprovalPolicyType.CertRequest, ...scope });
    const elsewhere = await h.seed.policy({ ...scope, scopeId: randomUUID() });
    const request = await h.seed.request(revocation);
    const kept = await h.seed.request(elsewhere);

    // Action
    await h.memory.transactionRunner.run(({ tx }) =>
      h.lifecycle.within(tx).purgeScopeOfAllTypes(scope.scopeType, scope.scopeId)
    );

    // Assert
    expect(await h.stores.approvalPolicyStore.listByIds([revocation.id, issuance.id, elsewhere.id])).toEqual([
      expect.objectContaining({ id: elsewhere.id })
    ]);
    expect(await h.stores.approvalRequestStore.findById(request.id)).toBeNull();
    expect(await h.stores.approvalRequestStore.findById(kept.id)).not.toBeNull();
    expect(h.events.emittedInTransaction).toEqual([]);
  });
});

describe("ApprovalLifecycleService.within(tx) approver removal", () => {
  test("should take a member off the steps and bypass lists while their pending requests keep them", async () => {
    // Setup
    const h = buildApprovals({ now: () => NOW });
    const member = randomUUID();
    const stays = randomUUID();
    const policy = await h.seed.policy({
      scopeType: ApprovalPolicyScope.PamFolder,
      scopeId: randomUUID(),
      steps: [step([userApprover(member), userApprover(stays)])],
      bypassers: [userApprover(member)]
    });
    const request = await h.seed.request(policy);
    const subject = { projectId: policy.projectId, scopeType: ApprovalPolicyScope.PamFolder, userId: member };

    // Action
    await h.memory.transactionRunner.run(async ({ tx }) => {
      await h.lifecycle.within(tx).removeApprover(subject);
      await h.lifecycle.within(tx).removeBypasser(subject);
    });

    // Assert
    const stored = await h.stores.approvalPolicyStore.findById(policy.id);
    expect(stored?.steps[0].approvers).toEqual([userApprover(stays)]);
    expect(stored?.bypassers).toEqual([]);
    expect((await h.stores.approvalRequestStore.findById(request.id))?.toJSON().steps[0].approvers).toEqual([
      userApprover(member),
      userApprover(stays)
    ]);
  });

  test("should take users leaving an org off the steps and bypass lists of the scope types given", async () => {
    // Setup
    const h = buildApprovals({ now: () => NOW });
    const member = randomUUID();
    const stays = randomUUID();
    const folder = await h.seed.policy({
      scopeType: ApprovalPolicyScope.PamFolder,
      scopeId: randomUUID(),
      steps: [step([userApprover(member), userApprover(stays)])],
      bypassers: [userApprover(member)]
    });
    const signer = await h.seed.policy({
      organizationId: folder.organizationId,
      scopeType: ApprovalPolicyScope.Signer,
      scopeId: randomUUID(),
      steps: [step([userApprover(member)])]
    });

    // Action
    await h.memory.transactionRunner.run(({ tx }) =>
      h.lifecycle.within(tx).removeUsersFromPoliciesInOrgs({
        orgIds: [folder.organizationId],
        userIds: [member],
        scopeTypes: [ApprovalPolicyScope.PamFolder]
      })
    );

    // Assert
    const stored = await h.stores.approvalPolicyStore.findById(folder.id);
    expect(stored?.steps[0].approvers).toEqual([userApprover(stays)]);
    expect(stored?.bypassers).toEqual([]);
    expect((await h.stores.approvalPolicyStore.findById(signer.id))?.steps[0].approvers).toEqual([
      userApprover(member)
    ]);
  });
});
