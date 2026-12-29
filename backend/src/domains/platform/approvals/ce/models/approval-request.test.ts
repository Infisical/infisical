import { PermissionDeniedError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";

import { ApprovalRequest, TOpenApprovalRequestInput } from "./approval-request";
import { ApproverIdentity } from "./approver-identity";
import {
  ApprovalRequestApprovalDecision,
  ApprovalRequestStatus,
  ApprovalRequestStepStatus,
  ApprovalReviewMode,
  ApproverType,
  ReviewOutcomeKind
} from "./enums";
import { Requester } from "./requester";

const NOW = new Date("2026-12-17T10:00:00Z");
const LATER = new Date("2026-12-17T11:00:00Z");

const user = (id: string) => ({ type: ApproverType.User, id });
const group = (id: string) => ({ type: ApproverType.Group, id });

const openInput = (overrides: Partial<TOpenApprovalRequestInput> = {}): TOpenApprovalRequestInput => ({
  projectId: "project-1",
  organizationId: "org-1",
  policy: {
    id: "policy-1",
    type: "pam-access",
    scopeType: "pam-folder",
    scopeId: "folder-1",
    steps: [
      { name: "Leads", requiredApprovals: 1, notifyApprovers: true, approvers: [user("alice"), group("leads")] },
      { name: "Security", requiredApprovals: 2, notifyApprovers: false, approvers: [user("bob"), user("carol")] }
    ]
  },
  requester: Requester.user("requester", { name: "Rae", email: "rae@example.com" }),
  payload: { accountId: "account-1" },
  justification: "Deploy fix",
  expiresAt: LATER,
  ...overrides
});

const alice = ApproverIdentity.of("alice", []);
const leadMember = ApproverIdentity.of("dave", ["leads"]);
const bob = ApproverIdentity.of("bob", []);
const carol = ApproverIdentity.of("carol", []);

describe("ApprovalRequest", () => {
  describe("open", () => {
    test("should start the first step and leave the rest pending", () => {
      const request = ApprovalRequest.open(openInput(), NOW);

      expect(request.status).toBe(ApprovalRequestStatus.Pending);
      expect(request.currentStepNumber).toBe(1);
      expect(request.steps.map((step) => [step.stepNumber, step.status, step.startedAt])).toEqual([
        [1, ApprovalRequestStepStatus.InProgress, NOW],
        [2, ApprovalRequestStepStatus.Pending, null]
      ]);
      expect(request.toJSON().requestData).toEqual({ version: 1, requestData: { accountId: "account-1" } });
      expect(request.isNew).toBe(true);
    });

    test("should copy the policy's scope and approvers", () => {
      const request = ApprovalRequest.open(openInput(), NOW);

      expect(request.scopeType).toBe("pam-folder");
      expect(request.scopeId).toBe("folder-1");
      expect(request.firstStepApprovers()).toEqual([user("alice"), group("leads")]);
      expect(request.bypassedApproverCount()).toBe(4);
    });
  });

  describe("openApproved", () => {
    test("should complete every step and stamp the auto-approval time", () => {
      const request = ApprovalRequest.openApproved(openInput({ autoApprovalEvidence: { approvedByRuleId: "r" } }), NOW);

      expect(request.status).toBe(ApprovalRequestStatus.Approved);
      expect(request.autoApprovedAt).toEqual(NOW);
      expect(request.steps.every((step) => step.status === ApprovalRequestStepStatus.Completed)).toBe(true);
      expect(request.steps.every((step) => step.startedAt === NOW && step.completedAt === NOW)).toBe(true);
    });
  });

  describe("approve", () => {
    test("should advance to the next step once the current one has enough approvals", () => {
      const request = ApprovalRequest.open(openInput(), NOW);

      const outcome = request.approve(leadMember, "ok", LATER);

      expect(outcome.kind).toBe(ReviewOutcomeKind.StepAdvanced);
      expect(outcome.approversToNotify).toEqual([user("bob"), user("carol")]);
      expect(request.currentStepNumber).toBe(2);
      expect(request.steps[0].status).toBe(ApprovalRequestStepStatus.Completed);
      expect(request.steps[0].completedAt).toEqual(LATER);
      expect(request.steps[1].status).toBe(ApprovalRequestStepStatus.InProgress);
      expect(request.steps[0].approvals[0]).toMatchObject({
        approverUserId: "dave",
        decision: ApprovalRequestApprovalDecision.Approved,
        comment: "ok"
      });
    });

    test("should record without advancing while the step needs more approvals", () => {
      const request = ApprovalRequest.open(openInput(), NOW);
      request.approve(alice, undefined, NOW);

      const outcome = request.approve(bob, undefined, NOW);

      expect(outcome.kind).toBe(ReviewOutcomeKind.Recorded);
      expect(request.status).toBe(ApprovalRequestStatus.Pending);
      expect(request.currentStepNumber).toBe(2);
    });

    test("should approve the request when the last step completes", () => {
      const request = ApprovalRequest.open(openInput(), NOW);
      request.approve(alice, undefined, NOW);
      request.approve(bob, undefined, NOW);

      const outcome = request.approve(carol, undefined, NOW);

      expect(outcome.kind).toBe(ReviewOutcomeKind.Approved);
      expect(outcome.completesRequest).toBe(true);
      expect(request.status).toBe(ApprovalRequestStatus.Approved);
    });

    test("should refuse an identity the current step does not name", () => {
      const request = ApprovalRequest.open(openInput(), NOW);

      expect(() => request.approve(bob, undefined, NOW)).toThrow(PermissionDeniedError);
      expect(() => request.approve(bob, undefined, NOW)).toThrow("You are not an eligible approver for this step");
    });

    test("should refuse a second decision by the same approver", () => {
      const request = ApprovalRequest.open(openInput(), NOW);
      request.approve(alice, undefined, NOW);
      request.approve(bob, undefined, NOW);

      expect(() => request.approve(bob, undefined, NOW)).toThrow("You have already approved this request");
    });

    test("should refuse a request that is not pending", () => {
      const request = ApprovalRequest.open(openInput(), NOW);
      request.cancel();

      expect(() => request.approve(alice, undefined, NOW)).toThrow(RuleViolationError);
      expect(() => request.approve(alice, undefined, NOW)).toThrow("Request is not pending");
    });
  });

  describe("reject", () => {
    test("should close the request on the first rejection", () => {
      const request = ApprovalRequest.open(openInput(), NOW);

      const outcome = request.reject(alice, "no", NOW);

      expect(outcome.kind).toBe(ReviewOutcomeKind.Rejected);
      expect(request.status).toBe(ApprovalRequestStatus.Rejected);
      expect(request.steps[0].approvals[0]).toMatchObject({
        decision: ApprovalRequestApprovalDecision.Rejected,
        comment: "no"
      });
    });

    test("should refuse an identity the current step does not name", () => {
      const request = ApprovalRequest.open(openInput(), NOW);

      expect(() => request.reject(carol, undefined, NOW)).toThrow(PermissionDeniedError);
    });

    test("should refuse an approver who already approved the step and keep the request pending", () => {
      const request = ApprovalRequest.open(openInput(), NOW);
      request.approve(alice, undefined, NOW);
      request.approve(bob, undefined, NOW);

      expect(() => request.reject(bob, "changed my mind", NOW)).toThrow(RuleViolationError);
      expect(() => request.reject(bob, "changed my mind", NOW)).toThrow("You have already approved this request");
      expect(request.status).toBe(ApprovalRequestStatus.Pending);
      expect(request.steps[1].approvals.map((approval) => approval.decision)).toEqual([
        ApprovalRequestApprovalDecision.Approved
      ]);
    });
  });

  describe("rejectAsRequester", () => {
    test("should refuse a requester who already approved the step and keep the request pending", () => {
      const request = ApprovalRequest.open(
        openInput({
          policy: {
            ...openInput().policy,
            steps: [
              { name: null, requiredApprovals: 2, notifyApprovers: false, approvers: [user("requester"), user("bob")] }
            ]
          }
        }),
        NOW
      );
      request.approve(ApproverIdentity.of("requester", []), null, NOW);

      expect(() => request.rejectAsRequester("requester", null, NOW)).toThrow("You have already approved this request");
      expect(request.status).toBe(ApprovalRequestStatus.Pending);
    });
  });

  describe("bypass", () => {
    test("should keep the bypasser's earlier approval instead of recording a second one", () => {
      // Setup
      const request = ApprovalRequest.open(
        openInput({
          policy: {
            ...openInput().policy,
            steps: [
              { name: null, requiredApprovals: 2, notifyApprovers: false, approvers: [user("requester"), user("bob")] }
            ]
          }
        }),
        NOW
      );
      request.approve(ApproverIdentity.of("requester", []), null, NOW);

      // Action
      request.bypass("requester", LATER);

      // Assert
      expect(request.steps[0].approvals.map((approval) => approval.approverUserId)).toEqual(["requester"]);
      expect(request.status).toBe(ApprovalRequestStatus.Approved);
    });

    test("should complete every step and approve with the bypasser's decision on the current step", () => {
      const request = ApprovalRequest.open(openInput(), NOW);

      request.bypass("requester", LATER);

      expect(request.status).toBe(ApprovalRequestStatus.Approved);
      expect(request.steps.every((step) => step.status === ApprovalRequestStepStatus.Completed)).toBe(true);
      expect(request.steps[0].approvals).toEqual([
        expect.objectContaining({ approverUserId: "requester", comment: null })
      ]);
      expect(request.steps[1].approvals).toEqual([]);
    });
  });

  describe("cancel and expire", () => {
    test("should cancel a pending request", () => {
      const request = ApprovalRequest.open(openInput(), NOW);

      request.cancel();

      expect(request.status).toBe(ApprovalRequestStatus.Cancelled);
    });

    test("should expire only a pending request past its expiry", () => {
      const request = ApprovalRequest.open(openInput(), NOW);

      expect(() => request.expire(NOW)).toThrow(StateConflictError);
      request.expire(new Date(LATER.getTime() + 1));
      expect(request.status).toBe(ApprovalRequestStatus.Expired);
    });

    test("should treat a request without an expiry as never expired", () => {
      const request = ApprovalRequest.open(openInput({ expiresAt: null }), NOW);

      expect(request.isExpired(new Date("2100-01-01"))).toBe(false);
    });
  });

  describe("isRequestedBy", () => {
    test("should match the requester only within the request's org", () => {
      const request = ApprovalRequest.open(openInput(), NOW);

      expect(request.isRequestedBy({ id: "requester", orgId: "org-1", type: ActorType.USER })).toBe(true);
      expect(request.isRequestedBy({ id: "requester", orgId: "org-2", type: ActorType.USER })).toBe(false);
      expect(request.isRequestedBy({ id: "requester", orgId: "org-1", type: ActorType.IDENTITY })).toBe(false);
    });

    test("should match a machine identity requester by its own column", () => {
      const request = ApprovalRequest.open(
        openInput({ requester: Requester.machineIdentity("mi-1", { name: "bot", email: "" }) }),
        NOW
      );

      expect(request.isRequestedBy({ id: "mi-1", orgId: "org-1", type: ActorType.IDENTITY })).toBe(true);
      expect(request.toJSON()).toMatchObject({ requesterId: null, machineIdentityId: "mi-1" });
    });
  });

  describe("restore", () => {
    test("should round-trip its record and remember the status it was read with", () => {
      const record = ApprovalRequest.open(openInput(), NOW).toJSON();

      const restored = ApprovalRequest.restore(record);
      restored.cancel();

      expect(restored.persistedStatus).toBe(ApprovalRequestStatus.Pending);
      expect(restored.statusChanged).toBe(true);
      expect(ApprovalRequest.restore(record).toJSON()).toEqual(record);
    });
  });
});

describe("Requester", () => {
  test("should accept a request Infisical raises itself, with no user or machine identity", () => {
    const requester = Requester.create({
      requesterId: null,
      machineIdentityId: null,
      requesterName: "Infisical automation",
      requesterEmail: ""
    });

    expect(requester.is({ id: "user-1", isMachineIdentity: false })).toBe(false);
    expect(requester.toJSON().requesterName).toBe("Infisical automation");
  });

  test("should refuse a request that names both a user and a machine identity", () => {
    expect(() =>
      Requester.create({ requesterId: "user-1", machineIdentityId: "mi-1", requesterName: "x", requesterEmail: "" })
    ).toThrow(RuleViolationError);
  });

  describe("resnapshotSteps", () => {
    test("should restart a pending request from the first step with the new steps, dropping decisions", () => {
      // Setup
      const request = ApprovalRequest.open(openInput(), NOW);
      request.approve(alice, null, NOW);

      // Action
      request.resnapshotSteps(
        [{ name: null, requiredApprovals: 1, notifyApprovers: false, approvers: [user("dave")] }],
        LATER
      );

      // Assert
      expect([request.toJSON().currentStep, request.hasReplacedSteps]).toEqual([1, true]);
      expect(request.steps.map((step) => [step.status, step.approvers, step.approvals.length])).toEqual([
        [ApprovalRequestStepStatus.InProgress, [user("dave")], 0]
      ]);
    });

    test("should refuse a request that is no longer pending", () => {
      // Setup
      const request = ApprovalRequest.open(openInput(), NOW);
      request.cancel();

      // Action
      const resnapshot = () => request.resnapshotSteps([], LATER);

      // Assert
      expect(resnapshot).toThrow(RuleViolationError);
    });
  });

  describe("rejectAsRequester", () => {
    test("should refuse anyone but the requester", () => {
      // Setup
      const request = ApprovalRequest.open(openInput(), NOW);

      // Action
      const reject = () => request.rejectAsRequester("alice", null, LATER);

      // Assert
      expect(reject).toThrow(PermissionDeniedError);
    });
  });

  describe("revisable review", () => {
    test("should open in revisable mode and refuse a final decision", () => {
      // Setup
      const request = ApprovalRequest.openForRevision(openInput(), NOW);

      // Action
      const approve = () => request.approve(alice, null, NOW);

      // Assert
      expect([request.status, request.reviewMode]).toEqual([ApprovalRequestStatus.Open, ApprovalReviewMode.Revisable]);
      expect(approve).toThrow(RuleViolationError);
    });

    test("should judge every step against the approvers eligible now", () => {
      // Setup
      const request = ApprovalRequest.openForRevision(openInput(), NOW);
      request.review("dave", ApprovalRequestApprovalDecision.Approved, null, NOW);
      const [leads, security] = request.steps;

      // Action
      const whileMember = request.reviewShortfall(new Map([[leads.id, new Set(["alice", "dave"])]]));
      const afterLeaving = request.reviewShortfall(new Map([[leads.id, new Set(["alice"])]]));

      // Assert
      expect(whileMember).toEqual({ stepNumber: 2, requiredApprovals: 2, approvedCount: 0 });
      expect(afterLeaving).toEqual({ stepNumber: 1, requiredApprovals: 1, approvedCount: 0 });
      expect(security.approvals).toEqual([]);
    });

    test("should keep a rejected request open", () => {
      // Setup
      const request = ApprovalRequest.openForRevision(openInput(), NOW);

      // Action
      request.review("alice", ApprovalRequestApprovalDecision.Rejected, "not yet", NOW);

      // Assert
      expect([request.status, request.hasRejection()]).toEqual([ApprovalRequestStatus.Open, true]);
    });
  });
});
