import { randomUUID } from "node:crypto";

import { poolStoreConnection, ReadFrom, singleStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { ApprovalGrant } from "../models/approval-grant";
import { ApprovalPolicy } from "../models/approval-policy";
import { ApprovalRequest } from "../models/approval-request";
import { ApproverIdentity } from "../models/approver-identity";
import {
  ApprovalRequestApprovalDecision,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApprovalRequestStepStatus,
  ApproverType,
  AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT,
  AutoApprovalBuiltInSubject,
  EnforcementLevel
} from "../models/enums";
import { Requester } from "../models/requester";
import { ApprovalGrantStore } from "./approval-grant-store";
import { ApprovalPolicyStore } from "./approval-policy-store";
import { ApprovalRequestStore } from "./approval-request-store";
import { AutoApprovalConfigStore } from "./auto-approval-config-store";

const h = setupIntegration();
const primary = { readFrom: ReadFrom.Primary };

const setup = async () => {
  const org = await h.factories.organization();
  const { project } = await h.factories.project({ orgId: org.id });
  const [approverA, approverB, requester] = await Promise.all([
    h.factories.user(),
    h.factories.user(),
    h.factories.user()
  ]);
  const connection = poolStoreConnection(h.db);
  return {
    org,
    project,
    approverA,
    approverB,
    requester,
    policies: new ApprovalPolicyStore(connection),
    requests: new ApprovalRequestStore(connection),
    grants: new ApprovalGrantStore(connection),
    autoApproval: new AutoApprovalConfigStore(connection)
  };
};

const newPolicy = (ctx: Awaited<ReturnType<typeof setup>>) =>
  ApprovalPolicy.create({
    projectId: ctx.project.id,
    organizationId: ctx.org.id,
    type: "pam-access",
    name: "Prod",
    conditions: [{ accountPaths: ["/prod"] }],
    constraints: { accessDuration: { min: "1m", max: "1h" } },
    steps: [
      {
        name: "Leads",
        requiredApprovals: 1,
        notifyApprovers: true,
        approvers: [{ type: ApproverType.User, id: ctx.approverA.id }]
      },
      {
        name: null,
        requiredApprovals: 1,
        notifyApprovers: false,
        approvers: [{ type: ApproverType.User, id: ctx.approverB.id }]
      }
    ],
    enforcementLevel: EnforcementLevel.Soft,
    bypassers: [{ type: ApproverType.User, id: ctx.requester.id }],
    scopeType: null,
    scopeId: null
  });

const openRequest = (ctx: Awaited<ReturnType<typeof setup>>, policy: ApprovalPolicy) =>
  ApprovalRequest.open({
    projectId: ctx.project.id,
    organizationId: ctx.org.id,
    policy: { id: policy.id, type: policy.type, scopeType: null, scopeId: null, steps: policy.snapshotSteps() },
    requester: Requester.user(ctx.requester.id, { name: "Rae", email: "rae@example.com" }),
    payload: { accountId: "a" },
    expiresAt: new Date(Date.now() + 60_000)
  });

describe("Approval stores", () => {
  test("should round-trip a policy with its steps and bypassers", async () => {
    const ctx = await setup();
    const created = await ctx.policies.create(newPolicy(ctx));

    const loaded = await ctx.policies.findById(created.id, primary);

    expect(loaded?.steps).toEqual(created.steps);
    expect(loaded?.bypassers).toEqual([{ type: ApproverType.User, id: ctx.requester.id }]);
    expect(loaded?.toJSON().conditions).toEqual({ version: 1, conditions: [{ accountPaths: ["/prod"] }] });
    expect(
      await ctx.policies.isProjectApprover(
        { projectId: ctx.project.id, userId: ctx.approverB.id, groupIds: [], type: "pam-access" },
        primary
      )
    ).toBe(true);
  });

  test("should leave updatedAt alone when only the steps change", async () => {
    const ctx = await setup();
    const created = await ctx.policies.create(newPolicy(ctx));
    const before = (await ctx.policies.findById(created.id, primary))!;

    before.changeSteps([
      {
        name: null,
        requiredApprovals: 1,
        notifyApprovers: false,
        approvers: [{ type: ApproverType.User, id: ctx.approverB.id }]
      }
    ]);
    const saved = await ctx.policies.save(before);

    expect(saved.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect(saved.stepCount).toBe(1);
  });

  test("should persist a decision and refuse a save that lost a race", async () => {
    const ctx = await setup();
    const policy = await ctx.policies.create(newPolicy(ctx));
    const created = await ctx.requests.create(openRequest(ctx, policy));

    const first = (await ctx.requests.findById(created.id, primary))!;
    const stale = (await ctx.requests.findById(created.id, primary))!;
    first.approve(ApproverIdentity.of(ctx.approverA.id, []), "ok");
    const saved = await ctx.requests.save(first);

    expect(saved.currentStepNumber).toBe(2);
    expect(saved.steps[0].status).toBe(ApprovalRequestStepStatus.Completed);
    expect(saved.steps[1].status).toBe(ApprovalRequestStepStatus.InProgress);
    expect(saved.steps[0].approvals).toHaveLength(1);

    stale.cancel();
    saved.approve(ApproverIdentity.of(ctx.approverB.id, []), null);
    const approved = await ctx.requests.save(saved);
    expect(approved.status).toBe(ApprovalRequestStatus.Approved);
    await expect(ctx.requests.save(stale)).rejects.toThrow(StateConflictError);
  });

  test("should close only pending requests and expire overdue ones", async () => {
    const ctx = await setup();
    const policy = await ctx.policies.create(newPolicy(ctx));
    const pending = await ctx.requests.create(openRequest(ctx, policy));
    const overdue = await ctx.requests.create(openRequest(ctx, policy));
    await h
      .db("approval_requests")
      .where({ id: overdue.id })
      .update({ expiresAt: new Date(Date.now() - 1000) });

    const expired = await ctx.requests.closeOverdue(500);
    const cancelled = await ctx.requests.closePending({ policyId: policy.id }, ApprovalRequestStatus.Cancelled);

    expect(expired.map((request) => request.id)).toContain(overdue.id);
    expect(cancelled.map((request) => request.id)).toEqual([pending.id]);
  });

  test("should save a revised review, the auto-approval outcome, and close a policy's open requests", async () => {
    const ctx = await setup();
    const policy = await ctx.policies.create(newPolicy(ctx));
    const opened = await ctx.requests.create(
      ApprovalRequest.openForRevision({
        projectId: ctx.project.id,
        organizationId: ctx.org.id,
        policy: { id: policy.id, type: "secret-change", scopeType: null, scopeId: null, steps: policy.snapshotSteps() },
        requester: Requester.user(ctx.requester.id, { name: "Rae", email: "rae@example.com" }),
        payload: {}
      })
    );
    const evidence = { approvedByRuleId: "rule-1", inputs: [], rules: [] };

    opened.review(ctx.approverA.id, ApprovalRequestApprovalDecision.Approved, "ok");
    opened.recordAutoApproval(evidence);
    const approved = await ctx.requests.save(opened);
    approved.review(ctx.approverA.id, ApprovalRequestApprovalDecision.Rejected, "changed my mind");
    const revised = await ctx.requests.save(approved);
    await ctx.requests.closeOpenByPolicy(policy.id);
    const closed = await ctx.requests.findById(opened.id, primary);

    expect(approved.autoApprovalEvidence).toEqual(evidence);
    expect(revised.autoApprovedAt).toBeNull();
    expect(revised.steps[0].approvals.map((approval) => [approval.decision, approval.comment])).toEqual([
      [ApprovalRequestApprovalDecision.Rejected, "changed my mind"]
    ]);
    expect(closed?.status).toBe(ApprovalRequestStatus.Closed);
  });

  test("should issue and revoke a grant once", async () => {
    const ctx = await setup();
    const policy = await ctx.policies.create(newPolicy(ctx));
    const request = await ctx.requests.create(openRequest(ctx, policy));
    const grant = await ctx.grants.create(
      ApprovalGrant.issue({ attributes: { accountId: "a" }, expiresAt: null }, request)
    );

    const active = await ctx.grants.list(
      { type: "pam-access", projectId: ctx.project.id, grantee: { id: ctx.requester.id, isMachineIdentity: false } },
      primary
    );
    const loaded = (await ctx.grants.findById(grant.id, primary))!;
    const stale = (await ctx.grants.findById(grant.id, primary))!;
    loaded.revoke(ctx.approverA.id, "done");
    await ctx.grants.save(loaded);
    stale.revoke(ctx.approverB.id, "again");

    expect(active.map((g) => g.id)).toEqual([grant.id]);
    expect((await ctx.grants.findById(grant.id, primary))?.status).toBe(ApprovalRequestGrantStatus.Revoked);
    await expect(ctx.grants.save(stale)).rejects.toThrow(StateConflictError);
  });

  test("should revoke only the active grants named, with no revoker, for privileges Access Control deleted", async () => {
    const ctx = await setup();
    const policy = await ctx.policies.create(newPolicy(ctx));
    const issue = async () =>
      ctx.grants.create(
        ApprovalGrant.issue({ attributes: {}, expiresAt: null }, await ctx.requests.create(openRequest(ctx, policy)))
      );
    const [active, expired, untouched] = [await issue(), await issue(), await issue()];
    await h.db("approval_request_grants").where({ id: expired.id }).update({ status: "expired" });
    const now = new Date();

    const revoked = await ctx.grants.revokeActiveByIds([active.id, expired.id, randomUUID()], now);

    const read = async (id: string) => (await ctx.grants.findById(id, primary))?.toJSON();
    expect(revoked).toBe(1);
    expect(await read(active.id)).toMatchObject({
      status: ApprovalRequestGrantStatus.Revoked,
      revokedAt: now,
      revokedByUserId: null,
      revocationReason: null
    });
    expect(await read(expired.id)).toMatchObject({ status: ApprovalRequestGrantStatus.Expired, revokedAt: null });
    expect((await read(untouched.id))?.status).toBe(ApprovalRequestGrantStatus.Active);
  });

  test("should expire only active grants past their expiry", async () => {
    const ctx = await setup();
    const policy = await ctx.policies.create(newPolicy(ctx));
    const issue = async (expiresAt: Date | null) =>
      ctx.grants.create(
        ApprovalGrant.issue({ attributes: {}, expiresAt }, await ctx.requests.create(openRequest(ctx, policy)))
      );
    const past = new Date(Date.now() - 60_000);
    const [overdue, current, unbounded, revokedOverdue] = [
      await issue(past),
      await issue(new Date(Date.now() + 60_000)),
      await issue(null),
      await issue(past)
    ];
    await h.db("approval_request_grants").where({ id: revokedOverdue.id }).update({ status: "revoked" });

    const expired = await ctx.grants.expireOverdue(new Date());

    const statusOf = async (id: string) => (await ctx.grants.findById(id, primary))?.status;
    expect(expired).toBe(1);
    expect(await Promise.all([overdue, current, unbounded, revokedOverdue].map((grant) => statusOf(grant.id)))).toEqual(
      [
        ApprovalRequestGrantStatus.Expired,
        ApprovalRequestGrantStatus.Active,
        ApprovalRequestGrantStatus.Active,
        ApprovalRequestGrantStatus.Revoked
      ]
    );
  });

  test("should delete a scope's requests and policies of every type when no type is given, and no other scope's", async () => {
    const ctx = await setup();
    const scopeId = randomUUID();
    const inScope = async (type: string, id: string) => {
      const policy = await ctx.policies.create(
        ApprovalPolicy.restore({ ...newPolicy(ctx).toJSON(), type, scopeType: "pki-application", scopeId: id })
      );
      const request = await ctx.requests.create(
        ApprovalRequest.open({
          projectId: ctx.project.id,
          organizationId: ctx.org.id,
          policy: { id: policy.id, type, scopeType: "pki-application", scopeId: id, steps: policy.snapshotSteps() },
          requester: Requester.user(ctx.requester.id, { name: "Rae", email: "rae@example.com" }),
          payload: {}
        })
      );
      return { policy, request };
    };
    const issuance = await inScope("cert-request", scopeId);
    const revocation = await inScope("cert-revocation", scopeId);
    const elsewhere = await inScope("cert-request", randomUUID());

    await ctx.requests.deleteInScope({ scopeType: "pki-application", scopeId });
    await ctx.policies.deleteInScope({ scopeType: "pki-application", scopeId });

    for (const { policy, request } of [issuance, revocation]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await ctx.requests.findById(request.id, primary)).toBeNull();
      // eslint-disable-next-line no-await-in-loop
      expect(await ctx.policies.findById(policy.id, primary)).toBeNull();
    }
    expect(await ctx.requests.findById(elsewhere.request.id, primary)).not.toBeNull();
    expect(await ctx.policies.findById(elsewhere.policy.id, primary)).not.toBeNull();
  });

  test("should read its own uncommitted rows inside a transaction", async () => {
    const ctx = await setup();

    await h.db.transaction(async (trx) => {
      const policies = new ApprovalPolicyStore(singleStoreConnection(trx));
      const created = await policies.create(newPolicy(ctx));
      expect((await policies.findByIdForUpdate(created.id))?.name).toBe("Prod");
    });
  });

  test("should replace a policy's auto-approval rules and refuse a subject with no form field", async () => {
    const ctx = await setup();
    const policy = await ctx.policies.create(newPolicy(ctx));

    await ctx.autoApproval.replace(policy.id, {
      inputs: [],
      rules: [
        {
          name: "Trusted",
          conditions: [
            { subject: AutoApprovalBuiltInSubject.Requester, constraint: "is-one-of", values: ["rae@example.com"] },
            {
              subject: AutoApprovalBuiltInSubject.DevicePosture,
              constraint: AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT,
              values: []
            }
          ]
        }
      ]
    });
    const stored = (await ctx.autoApproval.findByPolicyIds([policy.id], primary)).get(policy.id)!;
    const [rule] = stored.toJSON().rules;

    expect(stored.hasRules).toBe(true);
    expect(stored.hasRule(rule.id)).toBe(true);
    expect(rule.conditions.map((condition) => [condition.subject, condition.values])).toEqual([
      [AutoApprovalBuiltInSubject.Requester, ["rae@example.com"]],
      [AutoApprovalBuiltInSubject.DevicePosture, []]
    ]);

    await expect(
      ctx.autoApproval.replace(policy.id, {
        inputs: [],
        rules: [
          {
            name: "Ticket",
            conditions: [{ connectionId: policy.id, subject: "issue", constraint: "status-is", values: ["Done"] }]
          }
        ]
      })
    ).rejects.toThrow(RuleViolationError);

    await ctx.autoApproval.replace(policy.id, { inputs: [], rules: [] });
    expect((await ctx.autoApproval.findByPolicyIds([policy.id], primary)).get(policy.id)?.hasRules ?? false).toBe(
      false
    );
  });

  test("should delete a scope's requests and policy, keeping its grants, and lock a grant", async () => {
    const ctx = await setup();
    const scopeId = randomUUID();
    const scoped = ApprovalPolicy.restore({ ...newPolicy(ctx).toJSON(), scopeType: "signer", scopeId });
    const policy = await ctx.policies.create(scoped);
    const request = await ctx.requests.create(
      ApprovalRequest.open({
        projectId: ctx.project.id,
        organizationId: ctx.org.id,
        policy: { id: policy.id, type: policy.type, scopeType: "signer", scopeId, steps: policy.snapshotSteps() },
        requester: Requester.user(ctx.requester.id, { name: "Rae", email: "rae@example.com" }),
        payload: { signerId: scopeId }
      })
    );
    const grant = await ctx.grants.create(ApprovalGrant.issue({ attributes: {}, expiresAt: null }, request));

    await h.db.transaction(async (trx) => {
      const grants = new ApprovalGrantStore(singleStoreConnection(trx));
      expect((await grants.findByIdForUpdate(grant.id))?.id).toBe(grant.id);
    });
    const scope = { type: policy.type, scopeType: "signer", scopeId };
    await ctx.requests.deleteInScope(scope);
    await ctx.policies.deleteInScope(scope);

    expect(await ctx.requests.findById(request.id, primary)).toBeNull();
    expect(await ctx.policies.findById(policy.id, primary)).toBeNull();
    expect((await ctx.grants.findById(grant.id, primary))?.requestId).toBeNull();
  });

  test("should replace a pending request's steps and drop their decisions", async () => {
    const ctx = await setup();
    const policy = await ctx.policies.create(newPolicy(ctx));
    const created = await ctx.requests.create(openRequest(ctx, policy));
    created.approve(ApproverIdentity.of(ctx.approverA.id, []), null);
    await ctx.requests.save(created);

    const [pending] = await h.db.transaction(async (trx) =>
      new ApprovalRequestStore(singleStoreConnection(trx)).listPendingByPolicyForUpdate(policy.id)
    );
    pending.resnapshotSteps([
      {
        name: null,
        requiredApprovals: 1,
        notifyApprovers: false,
        approvers: [{ type: ApproverType.User, id: ctx.approverB.id }]
      }
    ]);
    await ctx.requests.save(pending);

    const stored = (await ctx.requests.findById(created.id, primary))!;
    expect([stored.toJSON().currentStep, stored.steps.length, stored.steps[0].approvals.length]).toEqual([1, 1, 0]);
    expect(stored.steps[0].approvers).toEqual([{ type: ApproverType.User, id: ctx.approverB.id }]);
  });
});
