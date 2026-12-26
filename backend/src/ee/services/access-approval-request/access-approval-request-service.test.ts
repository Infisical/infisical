import { describe, expect, test, vi } from "vitest";

import { ProjectMembershipRole } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import {
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestStatus,
  ApproverType,
  DelegatedApprovalRequestStatus
} from "@app/domains/platform/approvals/ce/module";
import { Plan } from "@app/domains/platform/license/ce/module";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";
import {
  ProjectPermissionActions,
  ProjectPermissionApprovalRequestActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";

import { externallyReviewedAccessRequestMessage } from "./access-approval-request-constants";
import { SecretAccessRequestEvent } from "./access-approval-request-events";
import { secretAccessApprovalRequestServiceFactory } from "./access-approval-request-service";
import { ApprovalStatus } from "./access-approval-request-types";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://example.com" })
}));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const actorOf = (id: string) =>
  ({
    principal: { type: ActorType.USER, id, authMethod: AuthMethod.EMAIL },
    org: { id: "org-1" }
  }) as unknown as TActorContext;

const pendingRequest = {
  id: "req-1",
  policyId: "policy-1",
  requesterId: "requester",
  organizationId: "org-1",
  projectId: "project-1",
  requestData: {
    version: 1,
    requestData: {
      permissions: [["read", "secrets", { environment: "dev", secretPath: { $glob: "/app" } }]],
      isTemporary: false,
      temporaryRange: null
    }
  },
  justification: null,
  status: ApprovalRequestStatus.Pending,
  expiresAt: null,
  grant: null,
  privilegeId: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z")
};

const delegatedRequest = {
  id: "delegated-1",
  requestId: "req-1",
  status: DelegatedApprovalRequestStatus.WaitingApproval
};

const canEditPolicies = Permission.fromRules({
  rules: [{ action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.SecretApproval }]
});
const cannotEditPolicies = Permission.fromRules({
  rules: [{ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.SecretApproval }]
});

const delegatedPolicy = {
  id: "policy-1",
  name: "Prod access",
  delegatedApproval: { type: "servicenow", connectionId: "connection-1" }
};

const createService = ({
  stillPending = true,
  delegated = delegatedRequest as unknown,
  policy = delegatedPolicy as unknown,
  permission = cannotEditPolicies,
  memberships = [] as { roles: { role: string }[] }[],
  projectAccess = "member" as "member" | "none"
} = {}) => {
  const cancelledAt = new Date("2026-01-02T00:00:00.000Z");
  const cancelRequest = vi
    .fn()
    .mockResolvedValue(
      stillPending ? { ...pendingRequest, status: ApprovalRequestStatus.Cancelled, updatedAt: cancelledAt } : null
    );
  const approveRequest = vi.fn();
  const rejectRequest = vi.fn();
  const retryDispatch = vi
    .fn()
    .mockResolvedValue({ delegatedPolicy: { policyId: "policy-1", type: "servicenow", connectionId: "connection-1" } });
  const findSecretAccessPolicies = vi.fn().mockResolvedValue(policy ? [policy] : []);
  const grants = {
    active: () =>
      memberships
        .flatMap((membership) => membership.roles)
        .map((role) => ({ isBuiltIn: (slug: string) => role.role === slug }))
  };
  const getSecretsPermission =
    projectAccess === "member"
      ? vi.fn().mockResolvedValue({ permission: Object.assign(permission, { grants }) })
      : vi
          .fn()
          .mockRejectedValue(
            new PermissionDeniedError({ message: "You are not a member of this project with ID project-1" })
          );

  const service = secretAccessApprovalRequestServiceFactory({
    secretAccessApprovalRequestDAL: {
      findSecretAccessRequestById: vi.fn().mockResolvedValue(pendingRequest)
    },
    secretAccessApprovalPolicyDAL: { findSecretAccessPolicies },
    secretsPermissionService: { getSecretsPermission },
    delegatedApprovalService: { findRequest: vi.fn().mockResolvedValue(delegated), cancelRequest, retryDispatch },
    approvalDecisionService: { approveRequest, rejectRequest }
  } as never);

  return { service, cancelRequest, approveRequest, rejectRequest, retryDispatch, findSecretAccessPolicies };
};

const cancelAs = (service: ReturnType<typeof createService>["service"], actorId: string) =>
  service.cancelAccessRequest({
    requestId: "req-1",
    actor: actorOf(actorId)
  });

describe("secretAccessApprovalRequestService.cancelAccessRequest", () => {
  test("lets the requester cancel their own pending delegated request", async () => {
    const { service, cancelRequest } = createService();

    const result = await cancelAs(service, "requester");

    expect(cancelRequest).toHaveBeenCalledWith("req-1");
    expect(result.projectId).toBe("project-1");
    expect(result.request).toMatchObject({
      id: "req-1",
      policyId: "policy-1",
      status: ApprovalStatus.REJECTED,
      updatedAt: new Date("2026-01-02T00:00:00.000Z")
    });
  });

  test("lets a user who can edit approval policies cancel someone else's request", async () => {
    const { service, cancelRequest } = createService({ permission: canEditPolicies });

    await cancelAs(service, "policy-admin");

    expect(cancelRequest).toHaveBeenCalledWith("req-1");
  });

  test("refuses someone else's request when the actor cannot edit approval policies", async () => {
    const { service, cancelRequest } = createService();

    await expect(cancelAs(service, "bystander")).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(cancelRequest).not.toHaveBeenCalled();
  });

  test("refuses a request that is not reviewed in an external approval system", async () => {
    const { service, cancelRequest } = createService({ delegated: null });

    await expect(cancelAs(service, "requester")).rejects.toThrow(
      "Access request with ID 'req-1' is not reviewed in an external approval system. Reject it instead."
    );
    expect(cancelRequest).not.toHaveBeenCalled();
  });

  test("refuses a request that was closed before the lock was taken", async () => {
    const { service } = createService({ stillPending: false });

    await expect(cancelAs(service, "requester")).rejects.toThrow("Only pending requests can be cancelled");
  });
});

describe("secretAccessApprovalRequestService.retryDelegatedApprovalDispatch", () => {
  const canReadRequests = Permission.fromRules({
    rules: [{ action: ProjectPermissionApprovalRequestActions.Read, subject: ProjectPermissionSub.ApprovalRequests }]
  });

  const retryAs = (service: ReturnType<typeof createService>["service"], actorId: string) =>
    service.retryDelegatedApprovalDispatch({ requestId: "req-1", actor: actorOf(actorId) });

  test("should let the requester resend their own request without reading other requests", async () => {
    const { service, retryDispatch } = createService();

    const result = await retryAs(service, "requester");

    expect(retryDispatch).toHaveBeenCalledWith({ approvalRequest: pendingRequest });
    expect(result).toMatchObject({
      projectId: "project-1",
      delegatedApprovalType: "servicenow",
      policyName: "Prod access",
      environment: "dev",
      secretPath: "/app",
      request: { id: "req-1", policyId: "policy-1" }
    });
  });

  test("should let a user who can read approval requests resend someone else's request", async () => {
    const { service, retryDispatch } = createService({ permission: canReadRequests });

    await retryAs(service, "reader");

    expect(retryDispatch).toHaveBeenCalledTimes(1);
  });

  test("should refuse someone else's request when the actor cannot read approval requests", async () => {
    const { service, retryDispatch } = createService({ permission: canEditPolicies });

    await expect(retryAs(service, "bystander")).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(retryDispatch).not.toHaveBeenCalled();
  });
});

describe("secretAccessApprovalRequestService.reviewAccessRequest", () => {
  const reviewAs = (service: ReturnType<typeof createService>["service"], status: ApprovalStatus) =>
    service.reviewAccessRequest({
      requestId: "req-1",
      status,
      actor: actorOf("reviewer")
    });

  test("refuses to approve a request reviewed in an external approval system", async () => {
    const { service, approveRequest } = createService();

    await expect(reviewAs(service, ApprovalStatus.APPROVED)).rejects.toThrow(
      externallyReviewedAccessRequestMessage("req-1")
    );
    expect(approveRequest).not.toHaveBeenCalled();
  });

  test("refuses to reject a request reviewed in an external approval system", async () => {
    const { service, rejectRequest } = createService();

    await expect(reviewAs(service, ApprovalStatus.REJECTED)).rejects.toThrow(
      externallyReviewedAccessRequestMessage("req-1")
    );
    expect(rejectRequest).not.toHaveBeenCalled();
  });

  test("refuses a local review when the policy now delegates approval, even without a delegated request", async () => {
    const { service, approveRequest } = createService({ delegated: null });

    await expect(reviewAs(service, ApprovalStatus.APPROVED)).rejects.toThrow(
      externallyReviewedAccessRequestMessage("req-1")
    );
    expect(approveRequest).not.toHaveBeenCalled();
  });

  test("answers a non-member with the membership refusal, not the external review message", async () => {
    const { service, findSecretAccessPolicies } = createService({ projectAccess: "none" });

    await expect(reviewAs(service, ApprovalStatus.APPROVED)).rejects.toThrow(
      "You are not a member of this project with ID project-1"
    );
    expect(findSecretAccessPolicies).not.toHaveBeenCalled();
  });

  test("refuses a member whose only active role is NoAccess before reading the policy", async () => {
    const { service, findSecretAccessPolicies } = createService({
      memberships: [{ roles: [{ role: ProjectMembershipRole.NoAccess }] }]
    });

    await expect(reviewAs(service, ApprovalStatus.APPROVED)).rejects.toThrow(
      "You are not authorized to review this request"
    );
    expect(findSecretAccessPolicies).not.toHaveBeenCalled();
  });
});

describe("secretAccessApprovalRequestService.reviewAccessRequest decisions", () => {
  const decisionAt = new Date("2026-01-03T00:00:00.000Z");

  const stepOf = (
    stepNumber: number,
    {
      approvers = [{ type: ApproverType.User, id: "reviewer" }],
      approvals = [] as { id: string; approverUserId: string; decision: ApprovalRequestApprovalDecision }[]
    } = {}
  ) => ({
    id: `step-${stepNumber}`,
    stepNumber,
    requiredApprovals: 1,
    approvers,
    approvals: approvals.map((approval) => ({ ...approval, stepId: `step-${stepNumber}`, createdAt: decisionAt }))
  });

  const createReviewService = ({
    stored = { currentStep: 1, steps: [stepOf(1)] } as { currentStep: number; steps: ReturnType<typeof stepOf>[] },
    decided = undefined as unknown,
    requester = null as unknown
  } = {}) => {
    const request = { ...pendingRequest, currentStep: 1 };
    const decision = { request: decided };
    const approveRequest = vi.fn().mockResolvedValue(decision);
    const rejectRequest = vi.fn().mockResolvedValue(decision);
    const findRequest = vi.fn().mockResolvedValue({ ...request, ...stored });
    const userFind = vi.fn().mockResolvedValue([]);

    const service = secretAccessApprovalRequestServiceFactory({
      secretAccessApprovalRequestDAL: { findSecretAccessRequestById: vi.fn().mockResolvedValue(request) },
      secretsPermissionService: {
        getSecretsPermission: vi
          .fn()
          .mockResolvedValue({ permission: Object.assign(cannotEditPolicies, { grants: { active: () => [] } }) })
      },
      secretAccessApprovalPolicyDAL: {
        findSecretAccessPolicies: vi.fn().mockResolvedValue([
          {
            id: "policy-1",
            name: "Prod access",
            delegatedApproval: null,
            environments: [{ slug: "dev" }],
            environment: { slug: "dev", name: "Development" },
            secretPath: "/app",
            allowedSelfApprovals: false,
            approvers: []
          }
        ])
      },
      userGroupMembershipDAL: {
        findGroupMembershipsByUserIdInOrg: vi.fn().mockResolvedValue([]),
        find: vi.fn().mockResolvedValue([])
      },
      projectDAL: { findById: vi.fn().mockResolvedValue({ id: "project-1", name: "Project", orgId: "org-1" }) },
      userDAL: { findById: vi.fn().mockResolvedValue(requester), find: userFind },
      approvalReads: { findRequest },
      approvalDecisionService: { approveRequest, rejectRequest },
      inAppNotificationService: { createUserNotifications: vi.fn() },
      secretsChatNotificationService: { sendNotification: vi.fn() },
      smtpService: { sendMail: vi.fn() }
    } as never);

    return { service, approveRequest, rejectRequest, userFind };
  };

  const reviewAs = (
    service: ReturnType<typeof createReviewService>["service"],
    status: ApprovalStatus,
    actorId = "reviewer"
  ) => service.reviewAccessRequest({ requestId: "req-1", status, actor: actorOf(actorId) });

  test("records the approval through Approvals and answers with the reviewer's decision", async () => {
    const { service, approveRequest } = createReviewService({
      decided: {
        ...pendingRequest,
        status: ApprovalRequestStatus.Approved,
        currentStep: 1,
        steps: [
          stepOf(1, {
            approvals: [
              { id: "approval-1", approverUserId: "reviewer", decision: ApprovalRequestApprovalDecision.Approved }
            ]
          })
        ]
      }
    });

    const result = await reviewAs(service, ApprovalStatus.APPROVED);

    expect(approveRequest).toHaveBeenCalledWith(
      "req-1",
      {},
      expect.objectContaining({ id: "reviewer", type: ActorType.USER, orgId: "org-1" }),
      ApprovalPolicyType.SecretAccess
    );
    expect(result).toEqual({
      id: "approval-1",
      requestId: "req-1",
      reviewerUserId: "reviewer",
      status: ApprovalRequestApprovalDecision.Approved,
      createdAt: decisionAt,
      updatedAt: decisionAt,
      projectId: "project-1",
      policyId: "policy-1",
      isBypass: false
    });
  });

  test("records a rejection through Approvals", async () => {
    const { service, rejectRequest, approveRequest } = createReviewService({
      decided: {
        ...pendingRequest,
        status: ApprovalRequestStatus.Rejected,
        currentStep: 1,
        steps: [
          stepOf(1, {
            approvals: [
              { id: "rejection-1", approverUserId: "reviewer", decision: ApprovalRequestApprovalDecision.Rejected }
            ]
          })
        ]
      }
    });

    const result = await reviewAs(service, ApprovalStatus.REJECTED);

    expect(rejectRequest).toHaveBeenCalledWith(
      "req-1",
      {},
      expect.objectContaining({ id: "reviewer" }),
      ApprovalPolicyType.SecretAccess
    );
    expect(approveRequest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: "rejection-1", status: ApprovalRequestApprovalDecision.Rejected });
  });

  test("lets the requester reject their own request without being a reviewer", async () => {
    const { service, rejectRequest } = createReviewService({
      stored: { currentStep: 1, steps: [stepOf(1, { approvers: [{ type: ApproverType.User, id: "someone" }] })] },
      decided: {
        ...pendingRequest,
        status: ApprovalRequestStatus.Rejected,
        currentStep: 1,
        steps: [
          stepOf(1, {
            approvals: [
              { id: "rejection-1", approverUserId: "requester", decision: ApprovalRequestApprovalDecision.Rejected }
            ]
          })
        ]
      }
    });

    await reviewAs(service, ApprovalStatus.REJECTED, "requester");

    expect(rejectRequest).toHaveBeenCalledTimes(1);
  });

  test("refuses an actor who is not a reviewer in the current step", async () => {
    const { service, approveRequest } = createReviewService({
      stored: { currentStep: 1, steps: [stepOf(1, { approvers: [{ type: ApproverType.User, id: "someone" }] })] }
    });

    await expect(reviewAs(service, ApprovalStatus.APPROVED)).rejects.toThrow("You are not a reviewer in this step");
    expect(approveRequest).not.toHaveBeenCalled();
  });

  test("refuses an actor who already reviewed the current step", async () => {
    const { service, approveRequest } = createReviewService({
      stored: {
        currentStep: 1,
        steps: [
          stepOf(1, {
            approvals: [
              { id: "approval-1", approverUserId: "reviewer", decision: ApprovalRequestApprovalDecision.Approved }
            ]
          })
        ]
      }
    });

    await expect(reviewAs(service, ApprovalStatus.APPROVED)).rejects.toThrow("You have already reviewed this request");
    expect(approveRequest).not.toHaveBeenCalled();
  });

  test("notifies the next step's approvers when the approval advances the request", async () => {
    const { service, userFind } = createReviewService({
      stored: {
        currentStep: 1,
        steps: [stepOf(1), stepOf(2, { approvers: [{ type: ApproverType.User, id: "next" }] })]
      },
      requester: { id: "requester", username: "requester", email: "requester@example.com" },
      decided: {
        ...pendingRequest,
        status: ApprovalRequestStatus.Pending,
        currentStep: 2,
        steps: [
          stepOf(1, {
            approvals: [
              { id: "approval-1", approverUserId: "reviewer", decision: ApprovalRequestApprovalDecision.Approved }
            ]
          }),
          stepOf(2, { approvers: [{ type: ApproverType.User, id: "next" }] })
        ]
      }
    });

    const result = await reviewAs(service, ApprovalStatus.APPROVED);

    expect(userFind).toHaveBeenCalledWith({ $in: { id: ["next"] } });
    expect(result).toMatchObject({ id: "approval-1", isBypass: false });
  });
});

const REQUEST_PERMISSIONS = [["read", "secrets", { environment: "dev", secretPath: { $glob: "/app" } }]];

const snapshotPolicy = {
  id: "policy-1",
  name: "Prod access",
  enforcementLevel: "hard",
  updatedAt: new Date("2026-10-28T10:00:00.000Z"),
  constraints: {
    version: 1 as const,
    constraints: {
      allowedSelfApprovals: true,
      requestExpirationTime: "1h",
      maxTimePeriod: null,
      requireJustification: false
    }
  }
};

const TX = { executionPromise: Promise.resolve() };

const createRequestService = ({
  lockedUpdatedAt = snapshotPolicy.updatedAt,
  requireJustification = false,
  activeGrant = null as unknown,
  pendingRequests = [] as unknown[],
  delegatedApprover = { policyId: "policy-1" } as unknown
} = {}) => {
  const lockForShare = vi.fn().mockResolvedValue({
    id: "policy-1",
    type: ApprovalPolicyType.SecretAccess,
    scopeType: null,
    scopeId: null,
    steps: [],
    updatedAt: lockedUpdatedAt
  });
  const createRequestFromPolicy = vi
    .fn()
    .mockResolvedValue({ request: { id: "req-1", type: ApprovalPolicyType.SecretAccess }, notifyApprovers: vi.fn() });
  const createRequest = vi.fn().mockResolvedValue({ id: "delegated-1" });
  const policyWithin = vi.fn(() => ({ lockForShare }));
  const delegatedWithin = vi.fn(() => ({
    findPolicy: vi.fn().mockResolvedValue(delegatedApprover),
    createRequest
  }));
  const emit = vi.fn().mockResolvedValue(undefined);

  const service = secretAccessApprovalRequestServiceFactory({
    additionalPrivilegeDAL: {
      transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(TX)
    },
    approvalPolicyService: { within: policyWithin },
    approvalRequestService: { within: () => ({ createRequestFromPolicy }) },
    delegatedApprovalService: { within: delegatedWithin },
    secretAccessApprovalGlobalResource: {
      policy: {
        match: vi.fn().mockResolvedValue({
          ...snapshotPolicy,
          constraints: {
            ...snapshotPolicy.constraints,
            constraints: { ...snapshotPolicy.constraints.constraints, requireJustification }
          }
        }),
        validate: vi.fn().mockReturnValue({ valid: true })
      },
      outcome: { matches: vi.fn().mockReturnValue(true) }
    },
    approvalReads: { listActiveGrants: vi.fn().mockResolvedValue(activeGrant ? [activeGrant] : []) },
    secretAccessApprovalRequestDAL: {
      findPendingRequests: vi.fn().mockResolvedValue(pendingRequests),
      findSecretAccessRequestById: vi.fn().mockResolvedValue(pendingRequest)
    },
    userDAL: {
      findById: vi.fn().mockResolvedValue({
        id: "requester",
        firstName: "Ada",
        lastName: "Lovelace",
        username: "ada",
        email: "ada@example.com"
      })
    },
    projectDAL: {
      findProjectBySlug: vi.fn().mockResolvedValue({ id: "project-1", name: "Project", orgId: "org-1" }),
      checkProjectUpgradeStatus: vi.fn().mockResolvedValue(undefined)
    },
    projectEnvDAL: { findOne: vi.fn().mockResolvedValue({ id: "env-1", slug: "dev", name: "Development" }) },
    secretsPermissionService: { getSecretsPermission: vi.fn().mockResolvedValue({ permission: canEditPolicies }) },
    queueService: { queue: vi.fn().mockResolvedValue(undefined) },
    licenseService: { getPlan: vi.fn().mockResolvedValue(Plan.restore({ ...testFeatures(), secretApproval: true })) },
    eventEmitter: { emit }
  } as never);

  return { service, lockForShare, createRequestFromPolicy, createRequest, delegatedWithin, policyWithin, emit };
};

const submitAccessRequest = (
  service: ReturnType<typeof createRequestService>["service"],
  overrides: Record<string, unknown> = {}
) =>
  service.createAccessApprovalRequest({
    projectSlug: "project",
    actor: actorOf("requester"),
    permissions: REQUEST_PERMISSIONS,
    isTemporary: false,
    ...overrides
  } as Parameters<ReturnType<typeof createRequestService>["service"]["createAccessApprovalRequest"]>[0]);

describe("secretAccessApprovalRequestService.createAccessApprovalRequest", () => {
  test("creates a delegated request while holding the lock on the unchanged policy", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-28T12:00:00.000Z"));
    const { service, lockForShare, createRequestFromPolicy, createRequest, delegatedWithin, policyWithin, emit } =
      createRequestService({
        lockedUpdatedAt: new Date(snapshotPolicy.updatedAt.getTime())
      });

    try {
      await submitAccessRequest(service);

      expect(lockForShare).toHaveBeenCalledWith("policy-1");
      expect(lockForShare.mock.invocationCallOrder[0]).toBeLessThan(
        createRequestFromPolicy.mock.invocationCallOrder[0]
      );
      expect(createRequestFromPolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          expiresAt: new Date("2026-10-28T13:00:00.000Z"),
          policy: { id: "policy-1", type: ApprovalPolicyType.SecretAccess, scopeType: null, scopeId: null, steps: [] },
          skipApproverNotification: true
        })
      );
      expect(lockForShare.mock.invocationCallOrder[0]).toBeLessThan(createRequest.mock.invocationCallOrder[0]);
      expect(createRequest).toHaveBeenCalledTimes(1);
      // The delegated request joins the transaction that locked the policy.
      expect((delegatedWithin.mock.calls as unknown[][]).at(-1)?.[0]).toBe(
        (policyWithin.mock.calls as unknown[][])[0][0]
      );
      expect(createRequest.mock.calls[0][0]).toMatchObject({ approvalRequest: { id: "req-1" } });
      expect(emit.mock.calls[0][1]).toBe(TX);
      expect(emit.mock.calls[0][0]).toMatchObject([
        { type: SecretAccessRequestEvent.Requested, data: { resourceId: "policy-1", targetIds: ["req-1"] } }
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("refuses when the policy was updated after the request matched it", async () => {
    const { service, createRequestFromPolicy, createRequest } = createRequestService({
      lockedUpdatedAt: new Date("2026-10-28T10:05:00.000Z")
    });

    await expect(submitAccessRequest(service)).rejects.toThrow(
      "Policy 'Prod access' was changed while the request was being created. Submit the request again."
    );
    expect(createRequestFromPolicy).not.toHaveBeenCalled();
    expect(createRequest).not.toHaveBeenCalled();
  });

  test.each([
    ["no note", {}],
    ["an empty note", { note: "" }],
    ["a whitespace-only note", { note: "   " }]
  ])("refuses a request with %s when the policy requires a justification", async (_, overrides) => {
    const { service, lockForShare, createRequestFromPolicy } = createRequestService({ requireJustification: true });

    await expect(submitAccessRequest(service, overrides)).rejects.toThrow(
      "Policy 'Prod access' requires a note explaining why you need access. Add a note and submit the request again."
    );
    expect(lockForShare).not.toHaveBeenCalled();
    expect(createRequestFromPolicy).not.toHaveBeenCalled();
  });

  test("creates a request with a note when the policy requires a justification", async () => {
    const { service, createRequestFromPolicy } = createRequestService({ requireJustification: true });

    await submitAccessRequest(service, { note: "Investigating the billing outage" });

    expect(createRequestFromPolicy).toHaveBeenCalledWith(
      expect.objectContaining({ justification: "Investigating the billing outage" })
    );
  });

  test("should refuse a temporary request without a range", async () => {
    const { service, lockForShare } = createRequestService();

    await expect(submitAccessRequest(service, { isTemporary: true })).rejects.toThrow(
      new BadRequestError({ message: "A temporary range is required for temporary requests" })
    );
    expect(lockForShare).not.toHaveBeenCalled();
  });

  test("ignores an active grant whose window already ended", async () => {
    const { service, createRequestFromPolicy } = createRequestService({
      activeGrant: { id: "grant-1", expiresAt: new Date("2020-01-01T00:00:00Z") }
    });

    await submitAccessRequest(service);

    expect(createRequestFromPolicy).toHaveBeenCalledOnce();
  });

  test("should refuse a request when the requester already holds an active grant for the same access", async () => {
    const { service, lockForShare } = createRequestService({ activeGrant: { id: "grant-1" } });

    await expect(submitAccessRequest(service)).rejects.toThrow(
      new BadRequestError({ message: "You already have an active privilege with the same criteria" })
    );
    expect(lockForShare).not.toHaveBeenCalled();
  });

  test("should refuse a request that repeats one of the requester's pending requests", async () => {
    const { service, lockForShare } = createRequestService({
      pendingRequests: [{ requestData: pendingRequest.requestData }]
    });

    await expect(submitAccessRequest(service)).rejects.toThrow(
      new BadRequestError({ message: "You already have a pending access request with the same criteria" })
    );
    expect(lockForShare).not.toHaveBeenCalled();
  });

  test("should accept a request that differs from a pending one only in being temporary", async () => {
    const { service, createRequestFromPolicy } = createRequestService({
      pendingRequests: [{ requestData: pendingRequest.requestData }]
    });

    await submitAccessRequest(service, { isTemporary: true, temporaryRange: "1h" });

    expect(createRequestFromPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        requestData: { permissions: REQUEST_PERMISSIONS, isTemporary: true, temporaryRange: "1h" }
      })
    );
  });

  test("should refuse a policy that has neither approvers nor a delegated approver", async () => {
    const { service, createRequestFromPolicy, createRequest } = createRequestService({ delegatedApprover: null });

    await expect(submitAccessRequest(service)).rejects.toThrow(
      new BadRequestError({ message: "Policy 'Prod access' has no approvers configured" })
    );
    expect(createRequestFromPolicy).not.toHaveBeenCalled();
    expect(createRequest).not.toHaveBeenCalled();
  });

  test("creates a request without a note when the policy does not require a justification", async () => {
    const { service, createRequestFromPolicy } = createRequestService();

    await submitAccessRequest(service);

    expect(createRequestFromPolicy).toHaveBeenCalledWith(expect.objectContaining({ justification: null }));
  });
});

describe("secretAccessApprovalRequestService.listApprovalRequests", () => {
  const canReadAllRequests = Permission.fromRules({
    rules: [{ action: ProjectPermissionApprovalRequestActions.Read, subject: ProjectPermissionSub.ApprovalRequests }]
  });

  const createListService = (permission = cannotEditPolicies) => {
    const findSecretAccessRequests = vi.fn().mockResolvedValue([]);
    const service = secretAccessApprovalRequestServiceFactory({
      projectDAL: { findProjectBySlug: vi.fn().mockResolvedValue({ id: "project-1" }) },
      secretsPermissionService: { getSecretsPermission: vi.fn().mockResolvedValue({ permission }) },
      secretAccessApprovalRequestDAL: { findSecretAccessRequests }
    } as never);
    return { service, findSecretAccessRequests };
  };

  const listAs = (
    service: ReturnType<typeof createListService>["service"],
    filters: { authorUserId?: string; envSlug?: string } = {}
  ) =>
    service.listApprovalRequests({
      projectSlug: "project",
      ...filters,
      actor: actorOf("requester")
    });

  test("filters by requester and environment in the query for a reader of all requests", async () => {
    const { service, findSecretAccessRequests } = createListService(canReadAllRequests);

    await listAs(service, { authorUserId: "someone", envSlug: "prod" });

    expect(findSecretAccessRequests).toHaveBeenCalledWith({
      projectId: "project-1",
      requesterId: "someone",
      envSlug: "prod"
    });
  });

  test("limits a member who cannot read all requests to their own", async () => {
    const { service, findSecretAccessRequests } = createListService();

    await listAs(service, { envSlug: "dev" });

    expect(findSecretAccessRequests).toHaveBeenCalledWith({
      projectId: "project-1",
      requesterId: "requester",
      envSlug: "dev"
    });
  });

  test("returns nothing when such a member asks for someone else's requests", async () => {
    const { service, findSecretAccessRequests } = createListService();

    await expect(listAs(service, { authorUserId: "someone" })).resolves.toEqual({ requests: [] });
    expect(findSecretAccessRequests).not.toHaveBeenCalled();
  });
});
