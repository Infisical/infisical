import { randomUUID } from "node:crypto";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

import { ApprovalPolicy } from "../../models/approval-policy";
import { ApprovalRequest } from "../../models/approval-request";
import { AUTO_APPROVAL_UNUSED_CONSTRAINT, TAutoApprovalEvidence } from "../../models/auto-approval-types";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestStatus,
  ApprovalRequestGrantStatus
} from "../../models/enums";
import { Requester } from "../../models/requester";
import { approvalIdentity, approvalUser } from "../../testing/approval-actor-fixture";
import { groupApprover, step, userApprover } from "../../testing/approvals-fixture";
import { buildApprovals } from "../../testing/build-approvals";
import { FakeApprovalType } from "../../testing/fake-approval-type";
import { approvingEvidence } from "../../testing/fake-auto-approval-service";
import { TCreateRequestInput } from "./service";

const requestInput = (policy: ApprovalPolicy, overrides: Partial<TCreateRequestInput> = {}): TCreateRequestInput => ({
  scope: ApprovalPolicyScope.Project,
  scopeId: policy.projectId,
  requestData: { resourceId: randomUUID() },
  requesterName: "Rae",
  requesterEmail: "rae@example.com",
  ...overrides
});

const requestsOf = (h: ReturnType<typeof buildApprovals>, policy: ApprovalPolicy) =>
  h.stores.approvalRequestStore.list({ type: policy.type, projectId: policy.projectId });

const JIRA_RECORD = { connectionId: "jira-connection", subject: "jira-ticket" };

// Evidence whose approving rule checks the Jira ticket wasn't used before, so approving claims it.
const claimingEvidence = (ruleId: string, stableId: string): TAutoApprovalEvidence => ({
  version: 1,
  evaluatedAt: new Date(0).toISOString(),
  approvedByRuleId: ruleId,
  inputs: [
    { inputId: "input-1", ...JIRA_RECORD, stableId, id: stableId, label: "Jira ticket", value: stableId, url: null }
  ],
  subjects: [],
  rules: [
    {
      id: ruleId,
      name: "Approved tickets",
      passed: true,
      conditions: [
        {
          id: "condition-1",
          ...JIRA_RECORD,
          constraint: AUTO_APPROVAL_UNUSED_CONSTRAINT,
          values: [],
          description: "",
          passed: true,
          reason: null
        }
      ]
    }
  ]
});

const approvedRequestLinking = (h: ReturnType<typeof buildApprovals>, policy: ApprovalPolicy, stableId: string) =>
  h.stores.approvalRequestStore.create(
    ApprovalRequest.openApproved({
      projectId: policy.projectId,
      organizationId: policy.organizationId,
      policy: {
        id: policy.id,
        type: policy.type,
        scopeType: policy.scopeType,
        scopeId: policy.scopeId,
        steps: policy.steps
      },
      requester: Requester.user(randomUUID(), { name: "Sam", email: "sam@example.com" }),
      payload: {},
      autoApprovalEvidence: claimingEvidence("earlier-rule", stableId)
    })
  );

describe("ApprovalRequestService.createRequest", () => {
  test("should refuse with the default message when no policy matches", async () => {
    // Setup
    const h = buildApprovals();
    const projectId = randomUUID();
    const actor = approvalUser({ orgId: randomUUID() });

    // Action
    const created = h.requests.createRequest(
      ApprovalPolicyType.PamAccess,
      { ...requestInput(await h.seed.policy()), scopeId: projectId },
      actor
    );

    // Assert
    await expect(created).rejects.toThrow(
      new PermissionDeniedError({
        message: "No policies match the requested resource, you can access it without a request"
      })
    );
  });

  test("should refuse with the type's message when no policy matches", async () => {
    // Setup
    const type = new FakeApprovalType();
    type.noMatchingPolicyMessage = "This account needs no approval";
    const h = buildApprovals({ types: [type] });
    const actor = approvalUser({ orgId: randomUUID() });

    // Action
    const created = h.requests.createRequest(
      ApprovalPolicyType.PamAccess,
      { ...requestInput(await h.seed.policy()), scopeId: randomUUID() },
      actor
    );

    // Assert
    await expect(created).rejects.toThrow(new PermissionDeniedError({ message: "This account needs no approval" }));
  });

  test("should open a pending request and ask the first step's approvers", async () => {
    // Setup
    const h = buildApprovals();
    const approverId = randomUUID();
    const policy = await h.seed.policy({ steps: [step([userApprover(approverId)])] });
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const { request } = await h.requests.createRequest(ApprovalPolicyType.PamAccess, requestInput(policy), actor);

    // Assert
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
    expect(h.notifier.notifications.map((notice) => [notice.event, notice.approvers])).toEqual([
      [ApprovalNotificationEvent.Requested, [userApprover(approverId)]]
    ]);
    expect(h.events.emitted.map((event) => event.type)).toEqual(["approvals.request.requested"]);
  });

  test("should store an approved request and its grant when a rule approves it", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy();
    await h.seed.autoApprovalRules(policy.id);
    h.engine.decide = async ({ stored }) => approvingEvidence(stored);
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const { request, grantId } = await h.requests.createRequest(
      ApprovalPolicyType.PamAccess,
      requestInput(policy, { requestData: { resourceId: "db-1" } }),
      actor
    );

    // Assert
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Approved);
    const grant = await h.stores.approvalGrantStore.findById(grantId!);
    expect([grant?.requestId, grant?.attributes, grant?.status]).toEqual([
      request.id,
      { resourceId: "db-1" },
      ApprovalRequestGrantStatus.Active
    ]);
  });

  test("should run the grant hook before the approval routine when a rule approves", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy();
    await h.seed.autoApprovalRules(policy.id);
    h.engine.decide = async ({ stored }) => approvingEvidence(stored);
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const { request, grantId } = await h.requests.createRequest(
      ApprovalPolicyType.PamAccess,
      requestInput(policy),
      actor
    );

    // Assert
    expect(type.calls).toEqual([
      { hook: "prepareGrant", requestId: request.id, bypassReason: null },
      { hook: "onGrantIssuedWithin", requestId: request.id, grantId },
      { hook: "postApprovalRoutine", requestId: request.id, actorId: actor.id }
    ]);
    expect(h.events.emitted.map((event) => event.type)).toEqual(["approvals.request.auto-approved"]);
  });

  test("should create no request when the grant hook refuses inside the auto-approval's transaction", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy();
    await h.seed.autoApprovalRules(policy.id);
    h.engine.decide = async ({ stored }) => approvingEvidence(stored);
    type.onGrantIssuedWithin = async () => {
      throw new RuleViolationError({ message: "The requester left the project" });
    };
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const creating = h.requests.createRequest(ApprovalPolicyType.PamAccess, requestInput(policy), actor);

    // Assert
    await expect(creating).rejects.toThrow("The requester left the project");
    expect(
      await h.stores.approvalRequestStore.list({ type: ApprovalPolicyType.PamAccess, projectId: policy.projectId })
    ).toEqual([]);
    expect(type.hooks("postApprovalRoutine")).toEqual([]);
    expect(h.events.emitted).toEqual([]);
  });

  test("should refuse an auto-approval when the policy changed after it was checked", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy();
    await h.seed.autoApprovalRules(policy.id);
    h.engine.decide = async ({ stored }) => approvingEvidence(stored);
    type.prepareGrant = async () => {
      const edited = (await h.stores.approvalPolicyStore.findById(policy.id))!;
      edited.rename("Edited meanwhile");
      await h.stores.approvalPolicyStore.save(edited);
      return { attributes: {}, expiresAt: null };
    };
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const created = h.requests.createRequest(ApprovalPolicyType.PamAccess, requestInput(policy), actor);

    // Assert
    await expect(created).rejects.toThrow(
      new RuleViolationError({
        message: "This request's approval policy changed while it was being checked. Submit it again."
      })
    );
    expect(await requestsOf(h, policy)).toEqual([]);
  });

  test("should refuse an auto-approval when the approving rule was removed after it was checked", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy();
    await h.seed.autoApprovalRules(policy.id);
    h.engine.decide = async ({ stored }) => approvingEvidence(stored);
    type.prepareGrant = async () => {
      await h.seed.autoApprovalRules(policy.id);
      return { attributes: {}, expiresAt: null };
    };
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const created = h.requests.createRequest(ApprovalPolicyType.PamAccess, requestInput(policy), actor);

    // Assert
    await expect(created).rejects.toThrow("This request's approval policy changed while it was being checked");
    expect(await requestsOf(h, policy)).toEqual([]);
  });

  test("should reject a request no rule approves on a policy without approvers", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy({ steps: [] });
    await h.seed.autoApprovalRules(policy.id);
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const created = h.requests.createRequest(ApprovalPolicyType.PamAccess, requestInput(policy), actor);

    // Assert
    await expect(created).rejects.toThrow(
      new RuleViolationError({
        message:
          'Request rejected because it didn\'t pass an auto-approval rule. There are no approvers to review it. Closest rule "Trusted requester": Ticket is not approved'
      })
    );
    expect(await requestsOf(h, policy)).toEqual([]);
  });

  test("should reject a machine identity's request on a policy without approvers", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy({ steps: [] });
    await h.seed.autoApprovalRules(policy.id);
    const actor = approvalIdentity({ orgId: policy.organizationId });

    // Action
    const created = h.requests.createRequest(
      ApprovalPolicyType.PamAccess,
      requestInput(policy, { machineIdentityId: actor.id }),
      actor
    );

    // Assert
    await expect(created).rejects.toThrow(
      new RuleViolationError({
        message:
          "Request rejected. There are no approvers to review it. Auto-approval doesn't apply to this request either."
      })
    );
    expect(h.engine.evaluations).toEqual([]);
  });

  test("should not check the rules when the requester skips auto-approval", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy({ steps: [step([userApprover(randomUUID())])] });
    await h.seed.autoApprovalRules(policy.id);
    h.engine.decide = async ({ stored }) => approvingEvidence(stored);
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const { request } = await h.requests.createRequest(
      ApprovalPolicyType.PamAccess,
      requestInput(policy, { skipAutoApproval: true }),
      actor
    );

    // Assert
    expect(h.engine.evaluations).toEqual([]);
    expect(request.status).toBe(ApprovalRequestStatus.Pending);
  });

  test("should not check the rules for a request the type keeps from auto-approval", async () => {
    // Setup
    const type = new FakeApprovalType();
    type.allowsAutoApproval = async () => false;
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy({ steps: [step([userApprover(randomUUID())])] });
    await h.seed.autoApprovalRules(policy.id);
    h.engine.decide = async ({ stored }) => approvingEvidence(stored);
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const { request } = await h.requests.createRequest(ApprovalPolicyType.PamAccess, requestInput(policy), actor);

    // Assert
    expect(h.engine.evaluations).toEqual([]);
    expect([request.status, request.autoApprovalEvidence]).toEqual([ApprovalRequestStatus.Pending, null]);
  });

  test("should refuse an auto-approval the type stopped allowing after the rules were checked", async () => {
    // Setup
    const type = new FakeApprovalType();
    const answers = [true, false];
    type.allowsAutoApproval = async () => answers.shift() ?? false;
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy();
    await h.seed.autoApprovalRules(policy.id);
    h.engine.decide = async ({ stored }) => approvingEvidence(stored);
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const created = h.requests.createRequest(ApprovalPolicyType.PamAccess, requestInput(policy), actor);

    // Assert
    await expect(created).rejects.toThrow(
      new RuleViolationError({ message: "Auto-approval no longer applies to this request. Submit it again." })
    );
    expect(await requestsOf(h, policy)).toEqual([]);
  });

  test("should keep the check on a pending request no rule approved", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy({ steps: [step([userApprover(randomUUID())])] });
    await h.seed.autoApprovalRules(policy.id);
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const { request } = await h.requests.createRequest(ApprovalPolicyType.PamAccess, requestInput(policy), actor);

    // Assert
    const stored = await h.stores.approvalRequestStore.findById(request.id);
    expect(stored?.status).toBe(ApprovalRequestStatus.Pending);
    expect(stored?.autoApprovedAt).toBeNull();
    expect(stored?.autoApprovalEvidence).toEqual(
      expect.objectContaining({ approvedByRuleId: null, rules: [expect.objectContaining({ passed: false })] })
    );
  });

  test("should hand the engine the request's context", async () => {
    // Setup
    const type = new FakeApprovalType();
    const device = { verificationId: "v-1", serialNumber: "SN-1", facts: {}, policy: {} };
    type.getAutoApprovalDevice = async () => device;
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy({ steps: [step([userApprover(randomUUID())])] });
    await h.seed.autoApprovalRules(policy.id);
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    await h.requests.createRequest(
      ApprovalPolicyType.PamAccess,
      requestInput(policy, {
        requestData: { resourceId: "db-1" },
        justification: "Incident 42",
        requestDuration: "1h"
      }),
      actor
    );

    // Assert
    const [evaluation] = h.engine.evaluations;
    expect([evaluation.orgId, evaluation.projectId, evaluation.requesterId]).toEqual([
      policy.organizationId,
      policy.projectId,
      actor.id
    ]);
    expect(evaluation.ctx).toEqual({
      device,
      requester: { email: "rae@example.com" },
      request: {
        policyType: ApprovalPolicyType.PamAccess,
        policyName: policy.name,
        requester: { name: "Rae", email: "rae@example.com" },
        justification: "Incident 42",
        duration: "1h",
        details: { resourceId: "db-1" }
      }
    });
  });

  test("should count a record as used only by an approved request of the same policy", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy({ steps: [step([userApprover(randomUUID())])] });
    const otherPolicy = await h.seed.policy();
    await h.seed.autoApprovalRules(policy.id);
    await approvedRequestLinking(h, otherPolicy, "PROJ-1");
    await approvedRequestLinking(h, policy, "PROJ-2");
    const actor = approvalUser({ orgId: policy.organizationId });
    await h.requests.createRequest(ApprovalPolicyType.PamAccess, requestInput(policy), actor);
    const { isRecordUsed } = h.engine.evaluations[0];
    const record = (stableId: string) => ({ ...JIRA_RECORD, stableId, recordId: stableId });

    // Action
    const used = await Promise.all([isRecordUsed(record("PROJ-1")), isRecordUsed(record("PROJ-2"))]);

    // Assert
    expect(used).toEqual([false, true]);
  });

  test("should refuse an auto-approval whose record another request of the policy was approved with meanwhile", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy();
    await h.seed.autoApprovalRules(policy.id);
    h.engine.decide = async ({ stored }) => claimingEvidence(stored.rules[0].id, "PROJ-1");
    type.prepareGrant = async () => {
      await approvedRequestLinking(h, policy, "PROJ-1");
      return { attributes: {}, expiresAt: null };
    };
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const created = h.requests.createRequest(ApprovalPolicyType.PamAccess, requestInput(policy), actor);

    // Assert
    await expect(created).rejects.toThrow(
      new RuleViolationError({ message: "Jira ticket PROJ-1 was just used for another request" })
    );
    expect(await requestsOf(h, policy)).toHaveLength(1);
  });
});

describe("ApprovalRequestService.cancelRequest", () => {
  test("should cancel the requester's pending request and run the rejection routine", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy();
    const actor = approvalUser({ orgId: policy.organizationId });
    const request = await h.seed.request(policy, { requesterId: actor.id });

    // Action
    await h.requests.cancelRequest(request.id, actor);

    // Assert
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Cancelled);
    expect(h.events.emittedInTransaction.flatMap(({ events }) => events.map((event) => event.type))).toEqual([
      "approvals.request.cancelled"
    ]);
    expect(type.hooks("postRejectionRoutine")).toEqual([
      { hook: "postRejectionRoutine", requestId: request.id, status: ApprovalRequestStatus.Cancelled }
    ]);
  });

  test("should refuse an actor who is not the requester", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy();
    const request = await h.seed.request(policy);

    // Action
    const cancelled = h.requests.cancelRequest(request.id, approvalUser({ orgId: policy.organizationId }));

    // Assert
    await expect(cancelled).rejects.toThrow(
      new PermissionDeniedError({ message: "You are not the requester of this request" })
    );
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });

  test("should refuse the requester when the type's requests are managed elsewhere", async () => {
    // Setup
    const type = new FakeApprovalType();
    type.cancelRefusedMessage = "Cancel this request from the certificate page";
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy();
    const actor = approvalUser({ orgId: policy.organizationId });
    const request = await h.seed.request(policy, { requesterId: actor.id });

    // Action
    const cancelled = h.requests.cancelRequest(request.id, actor);

    // Assert
    await expect(cancelled).rejects.toThrow(
      new RuleViolationError({ message: "Cancel this request from the certificate page" })
    );
    expect((await h.stores.approvalRequestStore.findById(request.id))?.status).toBe(ApprovalRequestStatus.Pending);
  });

  test("should refuse the requester acting from another org", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy();
    const actor = approvalUser({ orgId: randomUUID() });
    const request = await h.seed.request(policy, { requesterId: actor.id });

    // Action
    const cancelled = h.requests.cancelRequest(request.id, actor);

    // Assert
    await expect(cancelled).rejects.toThrow("You are not the requester of this request");
  });
});

describe("ApprovalRequestService.getRequestById canReview", () => {
  const NOW = new Date("2026-12-17T10:00:00Z");

  const setup = async () => {
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type], now: () => NOW });
    const orgId = randomUUID();
    const [first, second] = [approvalUser({ orgId }), approvalUser({ orgId })];
    const policy = await h.seed.policy({
      organizationId: orgId,
      steps: [step([userApprover(first.id)]), step([userApprover(second.id)])]
    });
    return { h, type, policy, orgId, approvers: [first, second] };
  };

  test("should let the approver named on the step in progress review it", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const request = await h.seed.request(policy);

    // Action
    const { request: fetched } = await h.requests.getRequestById(request.id, approvers[0]);

    // Assert
    expect(fetched.canReview).toBe(true);
  });

  test("should let a member of a group the step in progress names review it", async () => {
    // Setup
    const { h, orgId } = await setup();
    const member = approvalUser({ orgId });
    const groupId = h.directory.addGroup(orgId, [member.id]);
    const policy = await h.seed.policy({ organizationId: orgId, steps: [step([groupApprover(groupId)])] });
    const request = await h.seed.request(policy);

    // Action
    const { request: fetched } = await h.requests.getRequestById(request.id, member);

    // Assert
    expect(fetched.canReview).toBe(true);
  });

  test("should not let an approver named only on a later step review it while an earlier step is in progress", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const request = await h.seed.request(policy);

    // Action
    const { request: fetched } = await h.requests.getRequestById(request.id, approvers[1]);

    // Assert
    expect(fetched.canReview).toBe(false);
  });

  test("should not let a reader named on no step review it", async () => {
    // Setup
    const { h, type, policy, orgId } = await setup();
    type.canReadScope = async () => true;
    const request = await h.seed.request(policy);

    // Action
    const { request: fetched } = await h.requests.getRequestById(request.id, approvalUser({ orgId }));

    // Assert
    expect(fetched.canReview).toBe(false);
  });

  test("should not let an approver review a request that is no longer pending", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const requester = approvalUser({ orgId: policy.organizationId });
    const request = await h.seed.request(policy, { requesterId: requester.id });
    await h.requests.cancelRequest(request.id, requester);

    // Action
    const { request: fetched } = await h.requests.getRequestById(request.id, approvers[0]);

    // Assert
    expect([fetched.status, fetched.canReview]).toEqual([ApprovalRequestStatus.Cancelled, false]);
  });

  test("should not let an approver review a pending request that expired before the sweep closed it", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const request = await h.seed.request(policy, { expiresAt: new Date(NOW.getTime() - 60_000) });

    // Action
    const { request: fetched } = await h.requests.getRequestById(request.id, approvers[0]);

    // Assert
    expect([fetched.status, fetched.canReview]).toEqual([ApprovalRequestStatus.Pending, false]);
  });

  test("should not let an OAuth application with scoped access review, since approving and rejecting refuse it", async () => {
    // Setup
    const { h, policy, approvers } = await setup();
    const request = await h.seed.request(policy);
    const narrowed = approvalUser({ orgId: policy.organizationId, id: approvers[0].id, oauthScopes: [] });

    // Action
    const { request: fetched } = await h.requests.getRequestById(request.id, narrowed);

    // Assert
    expect(fetched.canReview).toBe(false);
  });

  test("should not let a saved approver the type's review check refuses review it, asking as a rejection", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup();
    const request = await h.seed.request(policy);
    const asked: ApprovalRequestApprovalDecision[] = [];
    type.assertCanReview = async ({ decision }) => {
      asked.push(decision);
      throw new PermissionDeniedError({ message: "You no longer have a role that can approve requests." });
    };

    // Action
    const { request: fetched } = await h.requests.getRequestById(request.id, approvers[0]);

    // Assert
    expect(fetched.canReview).toBe(false);
    expect(asked).toEqual([ApprovalRequestApprovalDecision.Rejected]);
  });

  test("should fail rather than hide the review when the type's review check errors", async () => {
    // Setup
    const { h, type, policy, approvers } = await setup();
    const request = await h.seed.request(policy);
    type.assertCanReview = async () => {
      throw new Error("connection terminated");
    };

    // Action
    const fetched = h.requests.getRequestById(request.id, approvers[0]);

    // Assert
    await expect(fetched).rejects.toThrow("connection terminated");
  });
});

describe("ApprovalRequestService approversCanNoLongerApprove", () => {
  const NOW = new Date("2026-12-17T10:00:00Z");

  const setup = async ({ flagsStale = true } = {}) => {
    const type = new FakeApprovalType();
    type.canReadScope = async () => true;
    const asked: string[][] = [];
    if (flagsStale) {
      type.findUndecidableRequestIds = async (requests) => {
        asked.push(requests.map((request) => request.id));
        return new Set(requests.map((request) => request.id));
      };
    }
    const h = buildApprovals({ types: [type], now: () => NOW });
    const policy = await h.seed.policy();
    const viewer = approvalUser({ orgId: policy.organizationId });
    const flags = async (requestId: string) => {
      const { request: fetched } = await h.requests.getRequestById(requestId, viewer);
      const { requests: listed } = await h.requests.listRequests(
        ApprovalPolicyType.PamAccess,
        ApprovalPolicyScope.Project,
        policy.projectId,
        viewer
      );
      return {
        fetched: fetched.approversCanNoLongerApprove,
        listed: listed.find((request) => request.id === requestId)?.approversCanNoLongerApprove
      };
    };
    return { h, type, policy, viewer, asked, flags };
  };

  test("should flag a pending request the type says its saved approvers can no longer approve", async () => {
    // Setup
    const { h, policy, flags } = await setup();
    const request = await h.seed.request(policy);

    // Action
    const result = await flags(request.id);

    // Assert
    expect(result).toEqual({ fetched: true, listed: true });
  });

  test("should not flag a request that is no longer pending, nor ask the type about it", async () => {
    // Setup
    const { h, policy, asked, flags } = await setup();
    const requester = approvalUser({ orgId: policy.organizationId });
    const request = await h.seed.request(policy, { requesterId: requester.id });
    await h.requests.cancelRequest(request.id, requester);

    // Action
    const result = await flags(request.id);

    // Assert
    expect(result).toEqual({ fetched: false, listed: false });
    expect(asked.flat()).not.toContain(request.id);
  });

  test("should not flag a pending request that expired before the sweep closed it", async () => {
    // Setup
    const { h, policy, flags } = await setup();
    const request = await h.seed.request(policy, { expiresAt: new Date(NOW.getTime() - 60_000) });

    // Action
    const result = await flags(request.id);

    // Assert
    expect(result).toEqual({ fetched: false, listed: false });
  });

  test("should leave the field off a type whose saved approvers can't go stale", async () => {
    // Setup
    const { h, policy, flags } = await setup({ flagsStale: false });
    const request = await h.seed.request(policy);

    // Action
    const result = await flags(request.id);

    // Assert
    expect(result).toEqual({ fetched: undefined, listed: undefined });
  });

  test("should ask the type about every pending request of a list at once", async () => {
    // Setup
    const { h, policy, viewer, asked } = await setup();
    const requests = await Promise.all([h.seed.request(policy), h.seed.request(policy), h.seed.request(policy)]);

    // Action
    const { requests: listed } = await h.requests.listRequests(
      ApprovalPolicyType.PamAccess,
      ApprovalPolicyScope.Project,
      policy.projectId,
      viewer
    );

    // Assert
    expect(listed.map((request) => request.approversCanNoLongerApprove)).toEqual([true, true, true]);
    expect(asked).toHaveLength(1);
    expect([...asked[0]].sort()).toEqual(requests.map((request) => request.id).sort());
  });
});
