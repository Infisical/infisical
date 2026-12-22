import { describe, expect, it, vi } from "vitest";

import { OrgMembershipStatus, ResourceMembershipRole, TApprovalRequests } from "@app/db/schemas";
import { ApplicationPermissionSub } from "@app/domains/certificates/cert-manager/ce/module";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ProjectPermissionApprovalRequestActions } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError } from "@app/lib/errors";
import { isScopeNarrowedRequest } from "@app/lib/request-context/oauth-delegation";

import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestStatus,
  ApproverType,
  CertRequestPolicyOperation
} from "./approval-policy-enums";
import { approvalPolicyServiceFactory, toApprovalActorContext } from "./approval-policy-service";
import { TCreatePolicyDTO } from "./approval-policy-types";
import { certRequestApprovalResourceFactory } from "./cert-request/cert-request-policy-factory";
import { certRevocationApprovalResourceFactory } from "./cert-revocation";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.example.com", isSmtpConfigured: true })
}));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/lib/request-context/oauth-delegation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/request-context/oauth-delegation")>()),
  isScopeNarrowedRequest: vi.fn().mockReturnValue(false)
}));

type TDeps = Parameters<typeof approvalPolicyServiceFactory>[0];

describe("approvalPolicyService.updateById constraints", () => {
  const actor = { type: ActorType.USER, id: "user-1", orgId: "org-1", authMethod: null } as never;

  const setup = (type: ApprovalPolicyType, storedConstraints: Record<string, unknown>) => {
    const stored = {
      id: "policy-1",
      type,
      projectId: "project-1",
      conditions: { version: 1, conditions: [] },
      constraints: { version: 1, constraints: storedConstraints }
    };
    const approvalPolicyDAL = {
      findById: vi.fn().mockResolvedValue(stored),
      findByIdForUpdate: vi.fn().mockResolvedValue(stored),
      transaction: vi.fn((fn: (tx: unknown) => unknown) => fn("tx")),
      updateById: vi.fn((id: string, doc: object) => Promise.resolve({ ...stored, ...doc })),
      findStepsByPolicyId: vi.fn().mockResolvedValue([]),
      findBypassersByPolicyId: vi.fn().mockResolvedValue([])
    };
    const domainChecks = { assertCanManagePolicy: vi.fn(), verifyPolicyActors: vi.fn() };
    const service = approvalPolicyServiceFactory({
      approvalPolicyDAL,
      autoApprovalService: { findByPolicyIds: vi.fn().mockResolvedValue(new Map()), toPolicyResponse: vi.fn() },
      resources: {
        [ApprovalPolicyType.CertRequest]: { ...certRequestApprovalResourceFactory({} as never), ...domainChecks },
        [ApprovalPolicyType.CertRevocation]: { ...certRevocationApprovalResourceFactory({} as never), ...domainChecks }
      }
    } as unknown as TDeps);
    const written = () => approvalPolicyDAL.updateById.mock.calls[0]?.[1] as { constraints?: unknown } | undefined;
    return { service, written };
  };

  it("keeps a cert-request policy's type when an update sends no type", async () => {
    const { service, written } = setup(ApprovalPolicyType.CertRequest, {
      operation: CertRequestPolicyOperation.Renewal
    });

    await service.updateById("policy-1", { constraints: {} } as never, actor, ApprovalPolicyType.CertRequest);

    expect(written()?.constraints).toEqual({
      version: 1,
      constraints: { operation: CertRequestPolicyOperation.Renewal }
    });
  });

  it("refuses an update that changes a cert-request policy's operation", async () => {
    const { service, written } = setup(ApprovalPolicyType.CertRequest, {
      operation: CertRequestPolicyOperation.Renewal
    });

    await expect(
      service.updateById(
        "policy-1",
        { constraints: { operation: CertRequestPolicyOperation.Issuance } } as never,
        actor,
        ApprovalPolicyType.CertRequest
      )
    ).rejects.toThrow(
      "This is a renewal policy, and constraints.operation can't be changed after a policy is created. Leave constraints.operation out of the update, or create a new issuance policy."
    );
    expect(written()).toBeUndefined();
  });

  it("replaces the constraints of a policy type without its own update rule", async () => {
    const { service, written } = setup(ApprovalPolicyType.CertRevocation, { stale: true });

    await service.updateById("policy-1", { constraints: {} } as never, actor, ApprovalPolicyType.CertRevocation);

    expect(written()?.constraints).toEqual({ version: 1, constraints: {} });
  });
});

describe("approvalPolicyService.notifyApprovedActionFailed", () => {
  const request = {
    id: "revocation-1",
    type: ApprovalPolicyType.CertRevocation,
    organizationId: "org-1",
    requesterId: "requester"
  } as TApprovalRequests;

  const buildNotifyingService = () => {
    const inAppNotificationService = { createUserNotifications: vi.fn().mockResolvedValue(undefined) };
    const approvalRequestDAL = {
      findStepsByRequestId: vi
        .fn()
        .mockResolvedValue([
          { approvers: [{ type: ApproverType.User, id: "approver-1" }] },
          { approvers: [{ type: ApproverType.User, id: "approver-2" }] }
        ])
    };
    const revocationResource = {
      buildNotification: vi.fn().mockImplementation(async ({ failureReason }: { failureReason?: string }) => ({
        inApp: { type: "approved-action-failed", title: "Revocation Failed", body: failureReason }
      }))
    };
    const service = approvalPolicyServiceFactory({
      approvalRequestDAL,
      inAppNotificationService,
      userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) },
      orgDAL: {
        findEffectiveOrgMembership: vi.fn().mockResolvedValue({ isActive: true }),
        findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: null })
      },
      resources: { [ApprovalPolicyType.CertRevocation]: revocationResource }
    } as unknown as TDeps);
    const notified = () =>
      inAppNotificationService.createUserNotifications.mock.calls.flatMap(([rows]) =>
        (rows as { userId: string; body: string }[]).map(({ userId, body }) => ({ userId, body }))
      );
    return { service, approvalRequestDAL, notified };
  };

  it("tells the requester and every step's approvers why the approved action failed", async () => {
    const ctx = buildNotifyingService();

    await ctx.service.notifyApprovedActionFailed(request, "AWS PCA timed out");

    expect(ctx.notified().sort((a, b) => a.userId.localeCompare(b.userId))).toEqual([
      { userId: "approver-1", body: "AWS PCA timed out" },
      { userId: "approver-2", body: "AWS PCA timed out" },
      { userId: "requester", body: "AWS PCA timed out" }
    ]);
  });

  it("doesn't throw when the approvers can't be loaded", async () => {
    const ctx = buildNotifyingService();
    ctx.approvalRequestDAL.findStepsByRequestId.mockRejectedValue(new Error("connection terminated"));

    await expect(ctx.service.notifyApprovedActionFailed(request, "AWS PCA timed out")).resolves.toBeUndefined();
  });
});

describe.each([ApprovalPolicyType.CertRevocation, ApprovalPolicyType.PamAccess])(
  "approvalPolicyService refuses a %s policy step its approvers can't complete",
  (policyType) => {
    const admin = toApprovalActorContext(
      actorContext({ principal: userPrincipal({ id: "admin-1" }), org: actorOrg({ id: "org-1" }) })
    );
    const steps = [{ requiredApprovals: 2, approvers: [{ type: ApproverType.User, id: "approver-1" }] }];
    const shortfall = new BadRequestError({
      message:
        "Step 1 requires 2 approvals but only has 1 approver. Add approvers to the step or lower its required approvals."
    });

    const build = () => {
      const approvalPolicyDAL = {
        findById: vi.fn().mockResolvedValue({
          id: "policy-1",
          type: policyType,
          projectId: "project-1",
          scopeType: null,
          scopeId: null
        }),
        transaction: vi.fn().mockRejectedValue(new Error("saved the policy"))
      };
      const service = approvalPolicyServiceFactory({
        approvalPolicyDAL,
        projectPermissionService: { getProjectPermission: vi.fn().mockResolvedValue({ hasRole: () => true }) },
        licenseService: { getPlan: vi.fn().mockResolvedValue({ has: () => true }) },
        resources: { [policyType]: {} }
      } as unknown as TDeps);
      return { service, approvalPolicyDAL };
    };

    it("on create", async () => {
      const { service, approvalPolicyDAL } = build();

      await expect(
        service.create(
          policyType,
          {
            scope: ApprovalPolicyScope.Project,
            scopeId: "project-1",
            name: "revocations",
            conditions: [],
            constraints: {},
            steps
          } as unknown as TCreatePolicyDTO,
          admin
        )
      ).rejects.toEqual(shortfall);
      expect(approvalPolicyDAL.transaction).not.toHaveBeenCalled();
    });

    it("on update", async () => {
      const { service, approvalPolicyDAL } = build();

      await expect(service.updateById("policy-1", { steps }, admin, policyType)).rejects.toEqual(shortfall);
      expect(approvalPolicyDAL.transaction).not.toHaveBeenCalled();
    });
  }
);

describe("approvalPolicyService review of a revocation by an approver removed from its Application", () => {
  const approver = toApprovalActorContext(
    actorContext({ principal: userPrincipal({ id: "approver-1" }), org: actorOrg({ id: "org-1" }) })
  );

  type TApplicationMembership = { actorUserId?: string; actorGroupId?: string; isActive: boolean; role?: string };

  const buildReviewingService = (
    applicationMemberships: TApplicationMembership[],
    {
      type = ApprovalPolicyType.CertRevocation,
      status = ApprovalRequestStatus.Pending,
      expiresAt = null,
      steps = [{ stepNumber: 1, approvers: [{ type: ApproverType.User, id: "approver-1" }], approvals: [] }],
      replicaMemberships = applicationMemberships,
      groupIds = [],
      replicaGroupIds = groupIds,
      completeDecision = false,
      queueHangs = false
    }: {
      type?: ApprovalPolicyType;
      status?: ApprovalRequestStatus;
      expiresAt?: Date | null;
      steps?: { stepNumber: number; approvers: { type: ApproverType; id: string }[]; approvals: unknown[] }[];
      replicaMemberships?: TApplicationMembership[];
      groupIds?: string[];
      replicaGroupIds?: string[];
      // Runs the decision's transaction, after which the primary has the rejected request and a replica doesn't yet.
      completeDecision?: boolean;
      // The requester is told, and queuing their in-app notice never finishes, as while Redis is down.
      queueHangs?: boolean;
    } = {}
  ) => {
    const primaryDb = { node: "primary" };
    const fromNode = <T>(db: unknown, primary: T, replica: T) => (db === primaryDb ? primary : replica);
    const memberships = applicationMemberships.map((m, i) => ({ ...m, id: `membership-${i}` }));
    const replicaMembershipRows = replicaMemberships.map((m, i) => ({ ...m, id: `membership-${i}` }));
    const request = {
      id: "revocation-1",
      type,
      projectId: "project-1",
      organizationId: "org-1",
      status,
      expiresAt,
      currentStep: 1,
      scopeType: ApprovalPolicyScope.PkiApplication,
      scopeId: "app-1",
      requesterId: queueHangs ? "requester" : undefined,
      requestData: { requestData: { commonName: "api.example.com" } }
    };
    const rejected = { ...request, status: ApprovalRequestStatus.Rejected };
    const inAppNotificationService = { createUserNotifications: vi.fn(() => new Promise<void>(() => {})) };
    const approvalRequestDAL = {
      findById: vi.fn(async (_id: string, db?: unknown) =>
        completeDecision ? fromNode(db, rejected, request) : request
      ),
      findStepsByRequestId: vi.fn().mockResolvedValue(steps),
      find: vi.fn().mockResolvedValue([request]),
      findStepsByRequestIds: vi.fn().mockResolvedValue({ [request.id]: steps }),
      transaction: completeDecision
        ? vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx"))
        : vi.fn().mockRejectedValue(new Error("reached the decision")),
      findByIdForUpdate: vi.fn().mockResolvedValue(request),
      updateById: vi.fn().mockResolvedValue(rejected)
    };
    const certificateService = { revokeApprovedCertificate: vi.fn() };
    const approvalPolicyDAL = { findByProjectId: vi.fn(), primaryNode: vi.fn().mockReturnValue(primaryDb) };
    const userGroupMembershipDAL = {
      findGroupMembershipsByUserIdInOrg: vi.fn(async (_userId: string, _orgId: string, db?: unknown) =>
        fromNode(db, groupIds, replicaGroupIds).map((groupId) => ({ groupId }))
      )
    };
    const revocationResource = certRevocationApprovalResourceFactory({
      approvalPolicyDAL,
      certificateService,
      membershipDAL: {
        find: vi.fn(async (_filter: unknown, opts?: { tx?: unknown }) =>
          fromNode(opts?.tx, memberships, replicaMembershipRows)
        )
      },
      membershipRoleDAL: {
        find: vi.fn(async (_filter: unknown, opts?: { tx?: unknown }) =>
          fromNode(opts?.tx, memberships, replicaMembershipRows).map((m) => ({
            membershipId: m.id,
            role: m.role ?? "operator"
          }))
        )
      },
      userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) },
      orgDAL: {
        findMembership: vi.fn().mockResolvedValue([]),
        findActorsWithActiveOrgAccess: vi.fn(),
        findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: null })
      },
      userDAL: { find: vi.fn().mockResolvedValue([]) }
    } as never);
    const postRejectionRoutine = vi.fn();
    const service = approvalPolicyServiceFactory({
      approvalRequestDAL,
      approvalPolicyDAL,
      approvalRequestApprovalsDAL: { create: vi.fn() },
      eventEmitter: { emit: vi.fn() },
      orgPermissionService: { getOrgPermission: vi.fn().mockResolvedValue(Permission.none()) },
      applicationPermissionService: {
        getApplicationPermission: vi.fn().mockResolvedValue(
          Permission.fromRules({
            rules: [
              {
                action: ProjectPermissionApprovalRequestActions.Read,
                subject: ApplicationPermissionSub.ApprovalRequests
              }
            ]
          })
        )
      },
      userGroupMembershipDAL,
      ...(queueHangs && {
        inAppNotificationService,
        orgDAL: {
          findEffectiveOrgMembership: vi.fn().mockResolvedValue({ isActive: true }),
          findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: null })
        },
        userDAL: { find: vi.fn().mockResolvedValue([]) }
      }),
      resources: { [ApprovalPolicyType.CertRevocation]: { ...revocationResource, postRejectionRoutine } }
    } as unknown as TDeps);
    return {
      service,
      approvalRequestDAL,
      certificateService,
      userGroupMembershipDAL,
      primaryDb,
      postRejectionRoutine,
      inAppNotificationService
    };
  };

  it("rejects and returns while the requester's notice can't be queued", async () => {
    const ctx = buildReviewingService([{ actorUserId: "approver-1", isActive: true }], {
      completeDecision: true,
      queueHangs: true
    });

    const result = await ctx.service.rejectRequest("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation);

    expect(result.request.status).toBe(ApprovalRequestStatus.Rejected);
    expect(ctx.postRejectionRoutine).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(ctx.inAppNotificationService.createUserNotifications).toHaveBeenCalledWith([
        expect.objectContaining({ userId: "requester" })
      ])
    );
  });

  it("tells the requester their request was rejected when the post-rejection routine fails", async () => {
    const ctx = buildReviewingService([{ actorUserId: "approver-1", isActive: true }], {
      completeDecision: true,
      queueHangs: true
    });
    ctx.postRejectionRoutine.mockRejectedValue(new Error("connection terminated"));

    await expect(
      ctx.service.rejectRequest("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation)
    ).rejects.toThrow("connection terminated");

    await vi.waitFor(() =>
      expect(ctx.inAppNotificationService.createUserNotifications).toHaveBeenCalledWith([
        expect.objectContaining({ userId: "requester" })
      ])
    );
  });

  it("hands the post-rejection routine and the response the rejected request while a replica still shows it pending", async () => {
    const ctx = buildReviewingService([{ actorUserId: "approver-1", isActive: true }], { completeDecision: true });

    const result = await ctx.service.rejectRequest("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation);

    expect(ctx.postRejectionRoutine).toHaveBeenCalledWith(
      expect.objectContaining({ id: "revocation-1", status: ApprovalRequestStatus.Rejected })
    );
    expect(result.request.status).toBe(ApprovalRequestStatus.Rejected);
    expect(ctx.approvalRequestDAL.findStepsByRequestId).toHaveBeenLastCalledWith("revocation-1", ctx.primaryDb);
  });

  it("refuses the approval and leaves the certificate alone", async () => {
    const ctx = buildReviewingService([{ actorUserId: "someone-else", isActive: true }]);

    await expect(
      ctx.service.approveRequest("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation)
    ).rejects.toBeInstanceOf(ForbiddenRequestError);
    expect(ctx.approvalRequestDAL.transaction).not.toHaveBeenCalled();
    expect(ctx.certificateService.revokeApprovedCertificate).not.toHaveBeenCalled();
    expect(ctx.userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      ctx.primaryDb
    );
  });

  it("refuses the rejection", async () => {
    const ctx = buildReviewingService([]);

    await expect(
      ctx.service.rejectRequest("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation)
    ).rejects.toBeInstanceOf(ForbiddenRequestError);
    expect(ctx.approvalRequestDAL.transaction).not.toHaveBeenCalled();
    expect(ctx.userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      ctx.primaryDb
    );
  });

  it("lets a current member of the Application go on to record the decision", async () => {
    const ctx = buildReviewingService([{ actorUserId: "approver-1", isActive: true }]);

    await expect(
      ctx.service.approveRequest("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation)
    ).rejects.toThrow("reached the decision");
  });

  it.each([
    ["approval", "approveRequest"],
    ["rejection", "rejectRequest"]
  ] as const)("refuses the %s from an approver demoted to Auditor", async (_label, method) => {
    const ctx = buildReviewingService([{ actorUserId: "approver-1", isActive: true, role: "auditor" }]);

    await expect(ctx.service[method]("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation)).rejects.toThrow(
      "You can't review this request because you no longer have a role in its Application that can approve requests."
    );
    expect(ctx.approvalRequestDAL.transaction).not.toHaveBeenCalled();
    expect(ctx.certificateService.revokeApprovedCertificate).not.toHaveBeenCalled();
  });

  it.each([
    ["still holds an approving role", [{ actorUserId: "approver-1", isActive: true, role: "operator" }], true],
    ["was demoted to Auditor", [{ actorUserId: "approver-1", isActive: true, role: "auditor" }], false],
    ["was removed from the Application", [{ actorUserId: "someone-else", isActive: true }], false],
    ["has a deactivated membership", [{ actorUserId: "approver-1", isActive: false }], false]
  ] as const)("tells a saved approver who %s whether they can review it", async (_label, memberships, expected) => {
    const ctx = buildReviewingService([...memberships]);

    const result = await ctx.service.getRequestById("revocation-1", approver);

    expect(result.request.canReview).toBe(expected);
  });

  it.each([
    ["holds an approving role through a group", "operator", true],
    ["holds only Auditor through a group", "auditor", false]
  ] as const)("tells a saved group approver who %s whether they can review it", async (_label, role, expected) => {
    const ctx = buildReviewingService([{ actorGroupId: "group-1", isActive: true, role }], {
      steps: [{ stepNumber: 1, approvers: [{ type: ApproverType.Group, id: "group-1" }], approvals: [] }],
      groupIds: ["group-1"]
    });

    const result = await ctx.service.getRequestById("revocation-1", approver);

    expect(result.request.canReview).toBe(expected);
  });

  it("lets an approver whose regained role a lagging replica hasn't seen review, as approving would", async () => {
    const ctx = buildReviewingService([{ actorUserId: "approver-1", isActive: true, role: "operator" }], {
      replicaMemberships: [{ actorUserId: "approver-1", isActive: true, role: "auditor" }]
    });

    const result = await ctx.service.getRequestById("revocation-1", approver);

    expect(result.request.canReview).toBe(true);
  });

  it("lets a group approver whose group link a lagging replica hasn't seen review, as approving would", async () => {
    const ctx = buildReviewingService([{ actorGroupId: "group-1", isActive: true }], {
      steps: [{ stepNumber: 1, approvers: [{ type: ApproverType.Group, id: "group-1" }], approvals: [] }],
      groupIds: ["group-1"],
      replicaGroupIds: []
    });

    const result = await ctx.service.getRequestById("revocation-1", approver);

    expect(result.request.canReview).toBe(true);
  });

  it("doesn't let an approver named only on a later step review while an earlier step is in progress", async () => {
    const ctx = buildReviewingService([{ actorUserId: "approver-1", isActive: true }], {
      steps: [
        { stepNumber: 1, approvers: [{ type: ApproverType.User, id: "approver-2" }], approvals: [] },
        { stepNumber: 2, approvers: [{ type: ApproverType.User, id: "approver-1" }], approvals: [] }
      ]
    });

    const result = await ctx.service.getRequestById("revocation-1", approver);

    expect(result.request.canReview).toBe(false);
    for (const decide of [ctx.service.approveRequest, ctx.service.rejectRequest]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(decide("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation)).rejects.toThrow(
        "You are not an eligible approver for this step"
      );
    }
  });

  it("doesn't let a caller named on no step review", async () => {
    const ctx = buildReviewingService([{ actorUserId: "approver-1", isActive: true }], {
      steps: [{ stepNumber: 1, approvers: [{ type: ApproverType.User, id: "approver-2" }], approvals: [] }]
    });

    const result = await ctx.service.getRequestById("revocation-1", approver);

    expect(result.request.canReview).toBe(false);
  });

  it("doesn't let an approver review a request that's no longer pending", async () => {
    const ctx = buildReviewingService([{ actorUserId: "approver-1", isActive: true }], {
      status: ApprovalRequestStatus.Approved
    });

    const result = await ctx.service.getRequestById("revocation-1", approver);

    expect(result.request.canReview).toBe(false);
  });

  it("doesn't let an approver review a pending request that has expired before the sweep closes it", async () => {
    const ctx = buildReviewingService([{ actorUserId: "approver-1", isActive: true }], {
      expiresAt: new Date(Date.now() - 60_000)
    });

    const result = await ctx.service.getRequestById("revocation-1", approver);

    expect(result.request.canReview).toBe(false);
  });

  it("lets a saved approver review a request type with no current access check", async () => {
    const ctx = buildReviewingService([], { type: ApprovalPolicyType.CertRequest });

    const result = await ctx.service.getRequestById("revocation-1", approver);

    expect(result.request.canReview).toBe(true);
  });

  it("doesn't let an OAuth application with scoped access review, since approving and rejecting refuse it", async () => {
    const ctx = buildReviewingService([{ actorUserId: "approver-1", isActive: true, role: "operator" }]);
    vi.mocked(isScopeNarrowedRequest).mockReturnValue(true);
    try {
      const result = await ctx.service.getRequestById("revocation-1", approver);

      expect(result.request.canReview).toBe(false);
      for (const decide of [ctx.service.approveRequest, ctx.service.rejectRequest]) {
        // eslint-disable-next-line no-await-in-loop
        await expect(decide("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation)).rejects.toThrow(
          "An OAuth application with scoped access cannot approve, reject, or bypass approval requests."
        );
      }
    } finally {
      vi.mocked(isScopeNarrowedRequest).mockReturnValue(false);
    }
  });
});

describe("approvalPolicyService approval of a request's last step", () => {
  const approver = toApprovalActorContext(
    actorContext({ principal: userPrincipal({ id: "approver-1" }), org: actorOrg({ id: "org-1" }) })
  );

  const buildApprovingService = ({ queueHangs = false } = {}) => {
    const request = {
      id: "revocation-1",
      type: ApprovalPolicyType.CertRevocation,
      projectId: "project-1",
      organizationId: "org-1",
      status: ApprovalRequestStatus.Pending,
      expiresAt: null,
      currentStep: 1,
      requesterId: "requester",
      scopeType: ApprovalPolicyScope.PkiApplication,
      scopeId: "app-1",
      requestData: { requestData: { commonName: "api.example.com" } }
    };
    const approved = { ...request, status: ApprovalRequestStatus.Approved };
    const steps = [
      {
        id: "step-1",
        stepNumber: 1,
        requiredApprovals: 1,
        approvers: [{ type: ApproverType.User, id: "approver-1" }],
        approvals: []
      }
    ];
    const memberships = [{ id: "membership-0", actorUserId: "approver-1", isActive: true }];
    const smtpService = { sendMail: vi.fn().mockResolvedValue(undefined) };
    const inAppNotificationService = {
      createUserNotifications: vi.fn(() => (queueHangs ? new Promise<void>(() => {}) : Promise.resolve()))
    };
    const revoke = vi.fn().mockResolvedValue(undefined);
    const revocationResource = certRevocationApprovalResourceFactory({
      approvalPolicyDAL: { findByProjectId: vi.fn(), primaryNode: vi.fn() },
      certificateService: { revokeApprovedCertificate: vi.fn() },
      membershipDAL: { find: vi.fn().mockResolvedValue(memberships) },
      membershipRoleDAL: {
        find: vi.fn().mockResolvedValue([{ membershipId: "membership-0", role: "operator" }])
      },
      userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) },
      orgDAL: {
        findMembership: vi.fn().mockResolvedValue([]),
        findActorsWithActiveOrgAccess: vi.fn(),
        findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: null })
      },
      userDAL: { find: vi.fn().mockResolvedValue([]) }
    } as never);
    const service = approvalPolicyServiceFactory({
      approvalRequestDAL: {
        findById: vi.fn().mockResolvedValueOnce(request).mockResolvedValue(approved),
        findStepsByRequestId: vi.fn().mockResolvedValue(steps),
        find: vi.fn().mockResolvedValue([request]),
        findStepsByRequestIds: vi.fn().mockResolvedValue({ [request.id]: steps }),
        transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx")),
        findByIdForUpdate: vi.fn().mockResolvedValue(request),
        updateById: vi.fn().mockResolvedValue(approved)
      },
      approvalPolicyDAL: { findByProjectId: vi.fn(), primaryNode: vi.fn() },
      approvalRequestApprovalsDAL: { create: vi.fn(), find: vi.fn().mockResolvedValue([]) },
      approvalRequestStepsDAL: { updateById: vi.fn() },
      eventEmitter: { emit: vi.fn() },
      orgPermissionService: { getOrgPermission: vi.fn().mockResolvedValue(Permission.none()) },
      applicationPermissionService: {
        getApplicationPermission: vi.fn().mockResolvedValue(
          Permission.fromRules({
            rules: [
              {
                action: ProjectPermissionApprovalRequestActions.Read,
                subject: ApplicationPermissionSub.ApprovalRequests
              }
            ]
          })
        )
      },
      userGroupMembershipDAL: {
        find: vi.fn().mockResolvedValue([]),
        findGroupMembershipsByUserIdInOrg: vi.fn().mockResolvedValue([])
      },
      userDAL: {
        find: vi.fn(async (filter: { id?: string; $in?: { id: string[] } }) => {
          const ids = filter.$in?.id ?? [filter.id];
          return [
            { id: "approver-1", email: "approver@example.com", username: "a" },
            { id: "requester", email: "requester@example.com", username: "r" }
          ].filter((user) => ids.includes(user.id));
        })
      },
      orgDAL: {
        findEffectiveOrgMembership: vi.fn().mockResolvedValue({ isActive: true }),
        findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: null })
      },
      inAppNotificationService,
      smtpService,
      resources: {
        [ApprovalPolicyType.CertRevocation]: {
          ...revocationResource,
          postApprovalRoutine: revoke
        }
      }
    } as unknown as TDeps);
    return { service, smtpService, inAppNotificationService, revoke };
  };

  it("runs the approved action and returns while the requester's notice can't be queued", async () => {
    const ctx = buildApprovingService({ queueHangs: true });

    await ctx.service.approveRequest("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation);

    expect(ctx.revoke).toHaveBeenCalledTimes(1);
  });

  it("tells the requester their request was approved when the approved action fails", async () => {
    const ctx = buildApprovingService();
    ctx.revoke.mockRejectedValue(new Error("connection terminated"));

    await expect(
      ctx.service.approveRequest("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation)
    ).rejects.toThrow("connection terminated");

    await vi.waitFor(() =>
      expect(ctx.inAppNotificationService.createUserNotifications).toHaveBeenCalledWith([
        expect.objectContaining({ userId: "requester" })
      ])
    );
  });

  it("tells the requester their request was approved", async () => {
    const ctx = buildApprovingService();

    await ctx.service.approveRequest("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation);

    await vi.waitFor(() =>
      expect(ctx.smtpService.sendMail).toHaveBeenCalledWith(
        expect.objectContaining({ recipients: ["requester@example.com"] })
      )
    );
    expect(ctx.inAppNotificationService.createUserNotifications).toHaveBeenCalledWith([
      expect.objectContaining({ userId: "requester" })
    ]);
  });
});

describe("approvalPolicyService rechecks a revocation approver under the request's lock", () => {
  const approver = toApprovalActorContext(
    actorContext({ principal: userPrincipal({ id: "approver-1" }), org: actorOrg({ id: "org-1" }) })
  );
  const groupMessage =
    "You can't review this request because the group that names you as an approver no longer has a role in its Application that can approve requests.";

  type TMembership = { actorUserId?: string; actorGroupId?: string; role?: string };

  // Step 1 names the actor directly and step 2 only through group-1. The check before the transaction sees step 1;
  // under the lock a concurrent approval has moved the request to step 2, and what the transaction reads is `inTx`.
  const build = ({ inTx, groupIdsInTx }: { inTx: TMembership[]; groupIdsInTx: string[] }) => {
    const primaryDb = { node: "primary" };
    const tx = { node: "tx" };
    const before: TMembership[] = [{ actorUserId: "approver-1" }, { actorGroupId: "group-1" }];
    const rows = (db: unknown) => (db === tx ? inTx : before).map((m, i) => ({ ...m, isActive: true, id: `m-${i}` }));
    const steps = [
      { id: "step-1", stepNumber: 1, approvers: [{ type: ApproverType.User, id: "approver-1" }], approvals: [] },
      { id: "step-2", stepNumber: 2, approvers: [{ type: ApproverType.Group, id: "group-1" }], approvals: [] }
    ];
    const request = {
      id: "revocation-1",
      type: ApprovalPolicyType.CertRevocation,
      projectId: "project-1",
      organizationId: "org-1",
      status: ApprovalRequestStatus.Pending,
      expiresAt: null,
      currentStep: 1,
      scopeType: ApprovalPolicyScope.PkiApplication,
      scopeId: "app-1"
    };
    const approvalRequestDAL = {
      findById: vi.fn().mockResolvedValue(request),
      findStepsByRequestId: vi.fn().mockResolvedValue(steps),
      find: vi.fn().mockResolvedValue([request]),
      findStepsByRequestIds: vi.fn().mockResolvedValue({ [request.id]: steps }),
      findByIdForUpdate: vi.fn().mockResolvedValue({ ...request, currentStep: 2 }),
      transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx))
    };
    const approvalRequestApprovalsDAL = {
      find: vi.fn().mockRejectedValue(new Error("reached the vote")),
      create: vi.fn().mockRejectedValue(new Error("reached the vote"))
    };
    const approvalPolicyDAL = { findByProjectId: vi.fn(), primaryNode: vi.fn().mockReturnValue(primaryDb) };
    const userGroupMembershipDAL = {
      findGroupMembershipsByUserIdInOrg: vi.fn(async (_u: string, _o: string, db?: unknown) =>
        (db === tx ? groupIdsInTx : ["group-1"]).map((groupId) => ({ groupId }))
      )
    };
    const membershipDAL = { find: vi.fn(async (_f: unknown, opts?: { tx?: unknown }) => rows(opts?.tx)) };
    const revocationResource = certRevocationApprovalResourceFactory({
      approvalPolicyDAL,
      certificateService: { revokeApprovedCertificate: vi.fn() },
      membershipDAL,
      membershipRoleDAL: {
        find: vi.fn(async (_f: unknown, opts?: { tx?: unknown }) =>
          rows(opts?.tx).map((m) => ({ membershipId: m.id, role: m.role ?? "operator" }))
        )
      },
      userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) },
      orgDAL: {
        findMembership: vi.fn().mockResolvedValue([]),
        findActorsWithActiveOrgAccess: vi.fn(),
        findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: null })
      },
      userDAL: { find: vi.fn().mockResolvedValue([]) }
    } as never);
    const service = approvalPolicyServiceFactory({
      approvalRequestDAL,
      approvalRequestApprovalsDAL,
      approvalPolicyDAL,
      orgPermissionService: { getOrgPermission: vi.fn().mockResolvedValue(Permission.none()) },
      applicationPermissionService: {
        getApplicationPermission: vi.fn().mockResolvedValue(
          Permission.fromRules({
            rules: [
              {
                action: ProjectPermissionApprovalRequestActions.Read,
                subject: ApplicationPermissionSub.ApprovalRequests
              }
            ]
          })
        )
      },
      userGroupMembershipDAL,
      resources: { [ApprovalPolicyType.CertRevocation]: revocationResource }
    } as unknown as TDeps);
    return { service, tx, approvalRequestApprovalsDAL, membershipDAL, userGroupMembershipDAL };
  };

  const decisions = [
    ["approval", "approveRequest"],
    ["rejection", "rejectRequest"]
  ] as const;

  it.each(decisions)(
    "refuses the %s once the step names them only through a group demoted to Auditor in the meantime",
    async (_label, method) => {
      const ctx = build({
        inTx: [{ actorUserId: "approver-1" }, { actorGroupId: "group-1", role: "auditor" }],
        groupIdsInTx: ["group-1"]
      });

      await expect(
        ctx.service[method]("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation)
      ).rejects.toThrow(groupMessage);
      expect(ctx.approvalRequestApprovalsDAL.create).not.toHaveBeenCalled();
    }
  );

  it.each(decisions)(
    "refuses the %s once they left the group the step names in the meantime",
    async (_label, method) => {
      const ctx = build({ inTx: [{ actorUserId: "approver-1" }, { actorGroupId: "group-1" }], groupIdsInTx: [] });

      await expect(
        ctx.service[method]("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation)
      ).rejects.toThrow("You are not an eligible approver for this step");
      expect(ctx.approvalRequestApprovalsDAL.create).not.toHaveBeenCalled();
    }
  );

  it.each(decisions)(
    "lets the %s through when the group still approves, reading memberships through the transaction",
    async (_label, method) => {
      const ctx = build({
        inTx: [{ actorUserId: "approver-1" }, { actorGroupId: "group-1" }],
        groupIdsInTx: ["group-1"]
      });

      await expect(
        ctx.service[method]("revocation-1", {}, approver, ApprovalPolicyType.CertRevocation)
      ).rejects.toThrow("reached the vote");
      expect(ctx.userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg).toHaveBeenCalledWith(
        "approver-1",
        "org-1",
        ctx.tx
      );
      expect(ctx.membershipDAL.find).toHaveBeenCalledWith(expect.anything(), { tx: ctx.tx });
    }
  );
});

describe("approvalPolicyService flags a pending request its saved approvers can no longer approve", () => {
  const viewer = toApprovalActorContext(
    actorContext({ principal: userPrincipal({ id: "viewer-1" }), org: actorOrg({ id: "org-1" }) })
  );

  const build = ({
    primaryRole,
    replicaRole,
    type = ApprovalPolicyType.CertRevocation,
    status = ApprovalRequestStatus.Pending,
    expiresAt = null,
    requestCount = 1
  }: {
    primaryRole: ResourceMembershipRole;
    replicaRole: ResourceMembershipRole;
    type?: ApprovalPolicyType;
    status?: ApprovalRequestStatus;
    expiresAt?: Date | null;
    requestCount?: number;
  }) => {
    const primaryDb = { node: "primary" };
    const membership = { id: "membership-1", actorUserId: "approver-1", isActive: true, scopeOrgId: "org-1" };
    const steps = [
      {
        stepNumber: 1,
        requiredApprovals: 1,
        approvers: [{ type: ApproverType.User, id: "approver-1" }],
        approvals: []
      }
    ];
    const request = {
      id: "revocation-1",
      type,
      projectId: "project-1",
      organizationId: "org-1",
      policyId: "policy-1",
      requesterId: "requester-1",
      status,
      expiresAt,
      currentStep: 1,
      scopeType: ApprovalPolicyScope.PkiApplication,
      scopeId: "app-1"
    };
    const approvalPolicyDAL = {
      find: vi.fn().mockResolvedValue([]),
      findBypassersByPolicyIds: vi.fn().mockResolvedValue({}),
      primaryNode: vi.fn().mockReturnValue(primaryDb)
    };
    const membershipDAL = { find: vi.fn().mockResolvedValue([membership]) };
    const revocationResource = certRevocationApprovalResourceFactory({
      approvalPolicyDAL,
      certificateService: { revokeApprovedCertificate: vi.fn() },
      membershipDAL,
      membershipRoleDAL: {
        find: vi.fn(async (_filter: unknown, opts?: { tx?: unknown }) => [
          { membershipId: membership.id, role: opts?.tx === primaryDb ? primaryRole : replicaRole }
        ])
      },
      userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) },
      orgDAL: {
        findMembership: vi
          .fn()
          .mockResolvedValue([{ actorUserId: "approver-1", isActive: true, status: OrgMembershipStatus.Accepted }]),
        findActorsWithActiveOrgAccess: vi.fn(),
        findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: null })
      },
      userDAL: { find: vi.fn().mockResolvedValue([]) }
    } as never);
    const requests = Array.from({ length: requestCount }, (_, i) => ({ ...request, id: `revocation-${i + 1}` }));
    const approvalRequestDAL = {
      findById: vi.fn().mockResolvedValue(request),
      findStepsByRequestId: vi.fn().mockResolvedValue(steps),
      find: vi.fn(async (filter: { $in: { id: string[] } }) => requests.filter((r) => filter.$in.id.includes(r.id))),
      findStepsByRequestIds: vi.fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, steps]))),
      findByProjectId: vi.fn().mockResolvedValue(requests.map((r) => ({ ...r, steps })))
    };
    const service = approvalPolicyServiceFactory({
      approvalRequestDAL,
      approvalRequestGrantsDAL: { find: vi.fn().mockResolvedValue([]), findOne: vi.fn().mockResolvedValue(null) },
      approvalPolicyDAL,
      pkiApplicationDAL: { findById: vi.fn().mockResolvedValue({ id: "app-1", projectId: "project-1" }) },
      orgPermissionService: { getOrgPermission: vi.fn().mockResolvedValue(Permission.none()) },
      applicationPermissionService: {
        getApplicationPermission: vi.fn().mockResolvedValue(
          Permission.fromRules({
            rules: [
              {
                action: ProjectPermissionApprovalRequestActions.Read,
                subject: ApplicationPermissionSub.ApprovalRequests
              }
            ]
          })
        )
      },
      userGroupMembershipDAL: { findGroupMembershipsByUserIdInOrg: vi.fn().mockResolvedValue([]) },
      resources: { [ApprovalPolicyType.CertRevocation]: revocationResource }
    } as unknown as TDeps);

    const flags = async () => {
      const { request: fetched } = await service.getRequestById("revocation-1", viewer);
      const { requests: listed } = await service.listRequests(
        type,
        ApprovalPolicyScope.PkiApplication,
        "app-1",
        viewer
      );
      return { fetched: fetched.approversCanNoLongerApprove, listed: listed[0].approversCanNoLongerApprove };
    };
    const listFlags = async () =>
      (await service.listRequests(type, ApprovalPolicyScope.PkiApplication, "app-1", viewer)).requests.map(
        (r) => r.approversCanNoLongerApprove
      );
    return { flags, listFlags, membershipDAL, approvalRequestDAL, primaryDb };
  };

  it("flags it once its only approver is demoted to Auditor, even while a replica still shows them as Operator", async () => {
    const ctx = build({ primaryRole: ResourceMembershipRole.Auditor, replicaRole: ResourceMembershipRole.Operator });

    expect(await ctx.flags()).toEqual({ fetched: true, listed: true });
  });

  it("doesn't flag it while its approver can still approve, even while a replica shows them demoted", async () => {
    const ctx = build({ primaryRole: ResourceMembershipRole.Operator, replicaRole: ResourceMembershipRole.Auditor });

    expect(await ctx.flags()).toEqual({ fetched: false, listed: false });
  });

  it("doesn't flag a pending request that has expired before the sweep closes it", async () => {
    const ctx = build({
      primaryRole: ResourceMembershipRole.Auditor,
      replicaRole: ResourceMembershipRole.Auditor,
      expiresAt: new Date(Date.now() - 60_000)
    });

    expect(await ctx.flags()).toEqual({ fetched: false, listed: false });
  });

  it.each([ApprovalRequestStatus.Approved, ApprovalRequestStatus.Rejected, ApprovalRequestStatus.Cancelled])(
    "doesn't flag a request that is %s",
    async (status) => {
      const ctx = build({
        primaryRole: ResourceMembershipRole.Auditor,
        replicaRole: ResourceMembershipRole.Auditor,
        status
      });

      expect(await ctx.flags()).toEqual({ fetched: false, listed: false });
    }
  );

  it("leaves the flag off request types whose saved approvers can't go stale", async () => {
    const ctx = build({
      primaryRole: ResourceMembershipRole.Auditor,
      replicaRole: ResourceMembershipRole.Auditor,
      type: ApprovalPolicyType.CertRequest
    });

    expect(await ctx.flags()).toEqual({ fetched: undefined, listed: undefined });
  });

  it("checks every pending request in an Application with one read of its requests, steps and approvers", async () => {
    const one = build({ primaryRole: ResourceMembershipRole.Auditor, replicaRole: ResourceMembershipRole.Operator });
    await one.listFlags();
    const many = build({
      primaryRole: ResourceMembershipRole.Auditor,
      replicaRole: ResourceMembershipRole.Operator,
      requestCount: 3
    });

    expect(await many.listFlags()).toEqual([true, true, true]);
    expect(many.membershipDAL.find).toHaveBeenCalledTimes(one.membershipDAL.find.mock.calls.length);
    expect(many.approvalRequestDAL.find).toHaveBeenCalledTimes(1);
    expect(many.approvalRequestDAL.findStepsByRequestIds).toHaveBeenCalledTimes(1);
    expect(many.approvalRequestDAL.findStepsByRequestIds).toHaveBeenCalledWith(
      ["revocation-1", "revocation-2", "revocation-3"],
      many.primaryDb
    );
  });
});

describe("approvalPolicyService closure events", () => {
  const TX = { isTransaction: true };
  const pamRequest = (id: string, status = ApprovalRequestStatus.Pending) =>
    ({
      id,
      type: ApprovalPolicyType.PamAccess,
      organizationId: "org-1",
      projectId: "project-1",
      requesterId: "carol",
      status,
      requestData: { requestData: { accountId: "account-1" } }
    }) as unknown as TApprovalRequests;

  const buildService = (approvalRequestDAL: Record<string, unknown>) => {
    const eventEmitter = { emit: vi.fn().mockResolvedValue(undefined) };
    const buildEvent = vi.fn(({ event, request }: { event: string; request: TApprovalRequests }) => ({
      type: `pam.${event}`,
      data: { targetIds: [request.id] }
    }));
    const service = approvalPolicyServiceFactory({
      approvalRequestDAL: {
        transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(TX)),
        ...approvalRequestDAL
      },
      approvalRequestGrantsDAL: { find: vi.fn().mockResolvedValue([]) },
      eventEmitter,
      resources: {
        [ApprovalPolicyType.PamAccess]: { buildEvent, matchesInputs: () => true }
      }
    } as unknown as TDeps);
    return { service, eventEmitter, buildEvent };
  };

  it("emits an expired event for each request the cron expires, in the expiry's transaction", async () => {
    const markExpiredRequests = vi.fn().mockResolvedValue([pamRequest("r1"), pamRequest("r2")]);
    const { service, eventEmitter } = buildService({ markExpiredRequests });

    await expect(service.expireOverdueRequests()).resolves.toBe(2);

    expect(markExpiredRequests).toHaveBeenCalledWith({ limit: 500 }, TX);
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      [
        { type: "pam.expired", data: { targetIds: ["r1"] } },
        { type: "pam.expired", data: { targetIds: ["r2"] } }
      ],
      TX
    );
  });

  it("expires a large backlog in committed batches", async () => {
    const batch = (prefix: string, size: number) => Array.from({ length: size }, (_, i) => pamRequest(`${prefix}${i}`));
    const markExpiredRequests = vi.fn().mockResolvedValueOnce(batch("a", 500)).mockResolvedValueOnce(batch("b", 3));
    const { service, eventEmitter } = buildService({ markExpiredRequests });

    await expect(service.expireOverdueRequests()).resolves.toBe(503);
    expect(markExpiredRequests).toHaveBeenCalledTimes(2);
    expect(eventEmitter.emit).toHaveBeenCalledTimes(2);
  });

  it("emits nothing when no request expired", async () => {
    const { service, eventEmitter } = buildService({ markExpiredRequests: vi.fn().mockResolvedValue([]) });

    await expect(service.expireOverdueRequests()).resolves.toBe(0);
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it("fails the expiry when its events can't be written, so the next run retries both", async () => {
    const { service, eventEmitter } = buildService({
      markExpiredRequests: vi.fn().mockResolvedValue([pamRequest("r1")])
    });
    eventEmitter.emit.mockRejectedValue(new Error("outbox unavailable"));

    await expect(service.expireOverdueRequests()).rejects.toThrow("outbox unavailable");
  });

  it("emits a cancelled event when the requester cancels, in the cancel's transaction", async () => {
    const update = vi.fn().mockResolvedValue([pamRequest("r1", ApprovalRequestStatus.Cancelled)]);
    const { service, eventEmitter } = buildService({
      findById: vi.fn().mockResolvedValue(pamRequest("r1")),
      update,
      findStepsByRequestId: vi.fn().mockResolvedValue([])
    });

    await service
      .cancelRequest("r1", { id: "carol", type: "user", orgId: "org-1", authMethod: null } as never)
      .catch(() => undefined);

    expect(update).toHaveBeenCalledWith(
      { id: "r1", status: ApprovalRequestStatus.Pending },
      { status: ApprovalRequestStatus.Cancelled },
      TX
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith([{ type: "pam.cancelled", data: { targetIds: ["r1"] } }], TX);
  });

  it("cancels only still-pending requests for a removed subject and emits for each", async () => {
    const update = vi.fn().mockResolvedValue([pamRequest("r1", ApprovalRequestStatus.Cancelled)]);
    const { service, eventEmitter } = buildService({
      find: vi.fn().mockResolvedValue([pamRequest("r1")]),
      update
    });

    await service.reapSubject(
      ApprovalPolicyType.PamAccess,
      { projectId: "project-1", inputs: {} as never, actorId: "admin", reason: "account deleted" },
      TX as never
    );

    expect(update).toHaveBeenCalledWith(
      { $in: { id: ["r1"] }, status: ApprovalRequestStatus.Pending },
      { status: ApprovalRequestStatus.Cancelled },
      TX
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith([{ type: "pam.cancelled", data: { targetIds: ["r1"] } }], TX);
  });
});
