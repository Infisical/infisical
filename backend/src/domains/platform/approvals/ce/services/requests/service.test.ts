import { randomUUID } from "node:crypto";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

import { ApprovalPolicy } from "../../models/approval-policy";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestStatus,
  ApprovalRequestGrantStatus
} from "../../models/enums";
import { approvalIdentity, approvalUser } from "../../testing/approval-actor-fixture";
import { step, userApprover } from "../../testing/approvals-fixture";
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
      { hook: "afterGrantIssued", requestId: request.id, grantId },
      { hook: "postApprovalRoutine", requestId: request.id, actorId: actor.id }
    ]);
    expect(h.events.emitted.map((event) => event.type)).toEqual(["approvals.request.auto-approved"]);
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
