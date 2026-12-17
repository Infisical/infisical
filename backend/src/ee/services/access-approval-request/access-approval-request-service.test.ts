import { describe, expect, test, vi } from "vitest";

import { ProjectMembershipRole } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { Plan } from "@app/domains/platform/license/ce/module";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";
import {
  ProjectPermissionActions,
  ProjectPermissionApprovalRequestActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { ApprovalRequestStatus } from "@app/services/approval-policy/approval-policy-enums";
import { DelegatedApprovalRequestStatus } from "@app/services/delegated-approval/delegated-approval-enums";

import { externallyReviewedAccessRequestMessage } from "./access-approval-request-constants";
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
  lockedRequest = pendingRequest as unknown,
  delegated = delegatedRequest as unknown,
  policy = delegatedPolicy as unknown,
  permission = cannotEditPolicies,
  memberships = [] as { roles: { role: string }[] }[],
  projectAccess = "member" as "member" | "none"
} = {}) => {
  let current = { ...pendingRequest };
  const updateById = vi.fn().mockImplementation(async (_id: string, patch: Partial<typeof pendingRequest>) => {
    current = { ...current, ...patch };
    return current;
  });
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
      findSecretAccessRequestById: vi.fn().mockImplementation(async () => current)
    },
    secretAccessApprovalPolicyDAL: { findSecretAccessPolicies },
    secretsPermissionService: { getSecretsPermission },
    delegatedApprovalService: { getRequestByRequestId: vi.fn().mockResolvedValue(delegated) },
    approvalRequestDAL: {
      transaction: vi.fn().mockImplementation(async (cb: (tx: string) => unknown) => cb("tx")),
      findByIdForUpdate: vi.fn().mockResolvedValue(lockedRequest),
      updateById
    }
  } as never);

  return { service, updateById, findSecretAccessPolicies };
};

const cancelAs = (service: ReturnType<typeof createService>["service"], actorId: string) =>
  service.cancelAccessRequest({
    requestId: "req-1",
    actor: actorOf(actorId)
  });

describe("secretAccessApprovalRequestService.cancelAccessRequest", () => {
  test("lets the requester cancel their own pending delegated request", async () => {
    const { service, updateById } = createService();

    const result = await cancelAs(service, "requester");

    expect(updateById).toHaveBeenCalledWith("req-1", { status: ApprovalRequestStatus.Cancelled }, "tx");
    expect(result.projectId).toBe("project-1");
    expect(result.request).toMatchObject({ id: "req-1", policyId: "policy-1", status: ApprovalStatus.REJECTED });
  });

  test("lets a user who can edit approval policies cancel someone else's request", async () => {
    const { service, updateById } = createService({ permission: canEditPolicies });

    await cancelAs(service, "policy-admin");

    expect(updateById).toHaveBeenCalledWith("req-1", { status: ApprovalRequestStatus.Cancelled }, "tx");
  });

  test("refuses someone else's request when the actor cannot edit approval policies", async () => {
    const { service, updateById } = createService();

    await expect(cancelAs(service, "bystander")).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(updateById).not.toHaveBeenCalled();
  });

  test("refuses a request that is not reviewed in an external approval system", async () => {
    const { service, updateById } = createService({ delegated: null });

    await expect(cancelAs(service, "requester")).rejects.toThrow(
      "Access request with ID 'req-1' is not reviewed in an external approval system. Reject it instead."
    );
    expect(updateById).not.toHaveBeenCalled();
  });

  test("refuses a request that was closed before the lock was taken", async () => {
    const { service, updateById } = createService({
      lockedRequest: { ...pendingRequest, status: ApprovalRequestStatus.Approved }
    });

    await expect(cancelAs(service, "requester")).rejects.toThrow("Only pending requests can be cancelled");
    expect(updateById).not.toHaveBeenCalled();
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
    const { service, updateById } = createService();

    await expect(reviewAs(service, ApprovalStatus.APPROVED)).rejects.toThrow(
      externallyReviewedAccessRequestMessage("req-1")
    );
    expect(updateById).not.toHaveBeenCalled();
  });

  test("refuses to reject a request reviewed in an external approval system", async () => {
    const { service, updateById } = createService();

    await expect(reviewAs(service, ApprovalStatus.REJECTED)).rejects.toThrow(
      externallyReviewedAccessRequestMessage("req-1")
    );
    expect(updateById).not.toHaveBeenCalled();
  });

  test("refuses a local review when the policy now delegates approval, even without a delegated request", async () => {
    const { service, updateById } = createService({ delegated: null });

    await expect(reviewAs(service, ApprovalStatus.APPROVED)).rejects.toThrow(
      externallyReviewedAccessRequestMessage("req-1")
    );
    expect(updateById).not.toHaveBeenCalled();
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

describe("secretAccessApprovalRequestService.reviewAccessRequest grants", () => {
  const TX = { executionPromise: Promise.resolve() };
  const GRANT_SPEC = { attributes: { permissions: [] }, expiresAt: null };
  const GRANT = { id: "grant-1" };

  const createReviewService = ({ requiredApprovals = 1, issueError = undefined as Error | undefined } = {}) => {
    const request = { ...pendingRequest, currentStep: 1 };
    const prepareGrant = vi.fn().mockResolvedValue(GRANT_SPEC);
    const afterGrantIssued = vi.fn().mockResolvedValue(undefined);
    const issueGrant = issueError ? vi.fn().mockRejectedValue(issueError) : vi.fn().mockResolvedValue(GRANT);
    const within = vi.fn(() => ({ issueGrant }));
    const updateById = vi.fn().mockResolvedValue(request);
    const steps = [{ id: "step-1", stepNumber: 1, requiredApprovals }];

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
      userGroupMembershipDAL: { findGroupMembershipsByUserIdInOrg: vi.fn().mockResolvedValue([]) },
      projectDAL: { findById: vi.fn().mockResolvedValue({ id: "project-1", name: "Project" }) },
      userDAL: { findById: vi.fn().mockResolvedValue(null) },
      approvalRequestDAL: {
        transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(TX)),
        findByIdForUpdate: vi.fn().mockResolvedValue(request),
        updateById
      },
      approvalRequestStepsDAL: { find: vi.fn().mockResolvedValue(steps), updateById: vi.fn() },
      approvalRequestStepEligibleApproversDAL: { find: vi.fn().mockResolvedValue([{ userId: "reviewer" }]) },
      approvalRequestApprovalsDAL: {
        find: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockResolvedValue({ id: "approval-1", approverUserId: "reviewer", decision: "approved" })
      },
      secretAccessApprovalGlobalResource: { prepareGrant, afterGrantIssued },
      approvalGrantIssuer: { within }
    } as never);

    return { service, prepareGrant, afterGrantIssued, issueGrant, updateById };
  };

  const approveAs = (service: ReturnType<typeof createReviewService>["service"]) =>
    service.reviewAccessRequest({ requestId: "req-1", status: ApprovalStatus.APPROVED, actor: actorOf("reviewer") });

  test("issues the grant in the approval's transaction and runs the type's follow-up after it", async () => {
    const { service, prepareGrant, afterGrantIssued, issueGrant, updateById } = createReviewService();

    await approveAs(service);

    expect(prepareGrant).toHaveBeenCalledWith(expect.objectContaining({ id: "req-1" }));
    expect(updateById).toHaveBeenCalledWith("req-1", { status: ApprovalRequestStatus.Approved }, TX);
    expect(issueGrant).toHaveBeenCalledWith({ id: "req-1" }, GRANT_SPEC, null);
    const [{ request: issuedFor, grant }] = afterGrantIssued.mock.calls[0] as [
      { request: { id: string }; grant: unknown }
    ];
    expect(issuedFor.id).toBe("req-1");
    expect(grant).toBe(GRANT);
    expect(afterGrantIssued.mock.invocationCallOrder[0]).toBeGreaterThan(issueGrant.mock.invocationCallOrder[0]);
  });

  test("prepares no grant for an approval that leaves the request pending", async () => {
    const { service, prepareGrant, afterGrantIssued, issueGrant } = createReviewService({ requiredApprovals: 2 });

    await approveAs(service);

    expect(prepareGrant).not.toHaveBeenCalled();
    expect(issueGrant).not.toHaveBeenCalled();
    expect(afterGrantIssued).not.toHaveBeenCalled();
  });

  test("skips the follow-up when the grant could not be written", async () => {
    const { service, afterGrantIssued } = createReviewService({ issueError: new Error("write failed") });

    await expect(approveAs(service)).rejects.toThrow("write failed");
    expect(afterGrantIssued).not.toHaveBeenCalled();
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

const createRequestService = ({ lockedUpdatedAt = snapshotPolicy.updatedAt, requireJustification = false } = {}) => {
  const findByIdForShare = vi.fn().mockResolvedValue({ id: "policy-1", updatedAt: lockedUpdatedAt });
  const create = vi.fn().mockResolvedValue({ id: "req-1" });
  const createRequest = vi.fn().mockResolvedValue({ id: "delegated-1" });

  const service = secretAccessApprovalRequestServiceFactory({
    approvalRequestDAL: {
      transaction: async (callback: (tx: string) => Promise<unknown>) => callback("tx"),
      create
    },
    approvalRequestStepsDAL: {},
    approvalRequestStepEligibleApproversDAL: {},
    approvalPolicyDAL: {
      findByIdForShare,
      findStepsByPolicyId: vi.fn().mockResolvedValue([])
    },
    delegatedApprovalService: {
      getPolicyByPolicyId: vi.fn().mockResolvedValue({ policyId: "policy-1" }),
      createRequest
    },
    secretAccessApprovalGlobalResource: {
      matchPolicy: vi.fn().mockResolvedValue({
        ...snapshotPolicy,
        constraints: {
          ...snapshotPolicy.constraints,
          constraints: { ...snapshotPolicy.constraints.constraints, requireJustification }
        }
      }),
      validateConstraints: vi.fn().mockReturnValue({ valid: true }),
      canAccess: vi.fn().mockResolvedValue(null)
    },
    secretAccessApprovalRequestDAL: {
      findPendingRequests: vi.fn().mockResolvedValue([]),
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
    licenseService: { getPlan: vi.fn().mockResolvedValue(Plan.restore({ ...testFeatures(), secretApproval: true })) }
  } as never);

  return { service, findByIdForShare, create, createRequest };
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
    const { service, findByIdForShare, create, createRequest } = createRequestService({
      lockedUpdatedAt: new Date(snapshotPolicy.updatedAt.getTime())
    });

    try {
      await submitAccessRequest(service);

      expect(findByIdForShare).toHaveBeenCalledWith("policy-1", "tx");
      expect(findByIdForShare.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ expiresAt: new Date("2026-10-28T13:00:00.000Z") }),
        "tx"
      );
      expect(findByIdForShare.mock.invocationCallOrder[0]).toBeLessThan(createRequest.mock.invocationCallOrder[0]);
      expect(createRequest).toHaveBeenCalledTimes(1);
      expect(createRequest.mock.calls[0][1]).toBe("tx");
      expect(createRequest.mock.calls[0][0]).toMatchObject({ approvalRequest: { id: "req-1" } });
    } finally {
      vi.useRealTimers();
    }
  });

  test("refuses when the policy was updated after the request matched it", async () => {
    const { service, create, createRequest } = createRequestService({
      lockedUpdatedAt: new Date("2026-10-28T10:05:00.000Z")
    });

    await expect(submitAccessRequest(service)).rejects.toThrow(
      "Policy 'Prod access' was changed while the request was being created. Submit the request again."
    );
    expect(create).not.toHaveBeenCalled();
    expect(createRequest).not.toHaveBeenCalled();
  });

  test.each([
    ["no note", {}],
    ["an empty note", { note: "" }],
    ["a whitespace-only note", { note: "   " }]
  ])("refuses a request with %s when the policy requires a justification", async (_, overrides) => {
    const { service, findByIdForShare, create } = createRequestService({ requireJustification: true });

    await expect(submitAccessRequest(service, overrides)).rejects.toThrow(
      "Policy 'Prod access' requires a note explaining why you need access. Add a note and submit the request again."
    );
    expect(findByIdForShare).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  test("creates a request with a note when the policy requires a justification", async () => {
    const { service, create } = createRequestService({ requireJustification: true });

    await submitAccessRequest(service, { note: "Investigating the billing outage" });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ justification: "Investigating the billing outage" }),
      "tx"
    );
  });

  test("creates a request without a note when the policy does not require a justification", async () => {
    const { service, create } = createRequestService();

    await submitAccessRequest(service);

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ justification: null }), "tx");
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
