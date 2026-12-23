import { describe, expect, it, vi } from "vitest";

import { ReadFrom } from "@app/domains/lib/data-access";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApproverType
} from "@app/domains/platform/approvals/ce/module";
import { BadRequestError, ForbiddenRequestError } from "@app/lib/errors";

import { certDeletionApprovalResourceFactory } from "./cert-deletion-policy-factory";

const NO_READS = {} as never;

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.example.com" })
}));

const applicationId = "6f1c1f1e-3a51-4b7e-9d7e-6c6d7f0b1a01";
const primaryDb = { node: "primary" };

type TTestMembership = { actorUserId: string | null; actorGroupId: string | null; role?: string };

const setup = (policies: unknown[] = [], memberships: TTestMembership[] = []) => {
  const withIds = memberships.map((m, i) => ({ ...m, id: `membership-${i}`, isActive: true, scopeOrgId: "org-1" }));
  const deps = {
    membershipDAL: {
      find: vi
        .fn()
        .mockImplementation(async (filter: { scope: string; $in?: { actorUserId?: string[] } }) =>
          filter.scope === "organization"
            ? (filter.$in?.actorUserId ?? []).map((actorUserId) => ({ actorUserId }))
            : withIds
        )
    },
    membershipService: {
      getMembersByActors: vi.fn(async (_scope: unknown, actors: { id: string }[]) =>
        withIds
          .filter((m) => actors.some((actor) => actor.id === (m.actorUserId ?? m.actorGroupId)))
          .map((m) => ({ isActive: true, viaGroupId: m.actorGroupId, roles: [{ role: m.role ?? "operator" }] }))
      )
    },
    membershipRoleDAL: {
      find: vi
        .fn()
        .mockImplementation(async ({ $in }: { $in: { membershipId: string[] } }) =>
          withIds
            .filter((m) => $in.membershipId.includes(m.id))
            .map((m) => ({ membershipId: m.id, role: m.role ?? "operator" }))
        )
    },
    userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) },
    orgDAL: {
      findMembership: vi
        .fn()
        .mockImplementation(async (filter: { $in: { actorUserId: string[] } }) =>
          filter.$in.actorUserId.map((actorUserId) => ({ actorUserId, isActive: true, status: "accepted" }))
        ),
      findActorsWithActiveOrgAccess: vi.fn().mockResolvedValue({ userIds: new Set(), identityIds: new Set() }),
      findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: null }),
      primaryNode: vi.fn().mockReturnValue(primaryDb)
    },
    userDAL: {
      find: vi.fn().mockImplementation(async ({ $in }: { $in: { id: string[] } }) =>
        $in.id.map((id) => ({
          id,
          isAccepted: true,
          firstName: "Ada",
          lastName: "Auditor",
          email: `${id}@example.com`
        }))
      )
    },
    groupDAL: { find: vi.fn().mockResolvedValue([]) },
    licenseService: { getPlan: vi.fn() },
    certificateService: { deleteApprovedCertificate: vi.fn().mockResolvedValue(undefined) }
  };
  const reads = {
    listPolicies: vi.fn().mockResolvedValue(policies),
    findPolicy: vi.fn(),
    listPendingRequests: vi.fn(),
    listActiveGrants: vi.fn(),
    findRequest: vi.fn(),
    listPoliciesByIds: vi.fn(),
    listRequestsByIds: vi.fn(),
    listSecretEnvironments: vi.fn(),
    countPolicies: vi.fn(),
    listGrantsByRequestIds: vi.fn()
  };
  return { deps, reads, resource: certDeletionApprovalResourceFactory(deps as never) };
};

const deletionPolicy = {
  id: "policy",
  isActive: true,
  scopeType: ApprovalPolicyScope.PkiApplication,
  scopeId: applicationId,
  conditions: { version: 1, conditions: [{ profileNames: ["prod-tls"] }] },
  steps: [
    {
      requiredApprovals: 1,
      approvers: [
        { type: ApproverType.User, id: "operator" },
        { type: ApproverType.User, id: "auditor" }
      ]
    }
  ]
};

describe("certDeletionApprovalResourceFactory.matchPolicy", () => {
  it("looks up deletion policies on the primary and keeps only the approvers who can approve now", async () => {
    const { reads, resource } = setup(
      [deletionPolicy],
      [
        { actorUserId: "operator", actorGroupId: null },
        { actorUserId: "auditor", actorGroupId: null, role: "auditor" }
      ]
    );

    const policy = await resource.matchPolicy(reads, "project", { profileName: "prod-tls", applicationId });

    expect(reads.listPolicies).toHaveBeenCalledWith(
      {
        type: ApprovalPolicyType.CertDeletion,
        projectId: "project",
        scopeType: ApprovalPolicyScope.PkiApplication,
        scopeId: applicationId
      },
      { readFrom: ReadFrom.Primary }
    );
    expect(policy?.steps).toEqual([
      expect.objectContaining({ approvers: [{ type: ApproverType.User, id: "operator" }], approverCount: 1 })
    ]);
  });

  it("matches nothing when no deletion policy lists the certificate's profile", async () => {
    const { reads, resource } = setup([deletionPolicy]);

    await expect(resource.matchPolicy(reads, "project", { profileName: "dev-tls", applicationId })).resolves.toBeNull();
  });
});

describe("certDeletionApprovalResourceFactory approver checks", () => {
  const request = { projectId: "project", scopeType: ApprovalPolicyScope.PkiApplication, scopeId: applicationId };

  it("refuses an Auditor's review of a deletion request", async () => {
    const { resource } = setup([], [{ actorUserId: "auditor", actorGroupId: null, role: "auditor" }]);

    await expect(
      resource.assertCanReview!({
        reads: NO_READS,
        request: request as never,
        decision: ApprovalRequestApprovalDecision.Approved,
        actor: { id: "auditor" } as never,
        userGroupIds: new Set(),
        stepApprovers: [{ type: ApproverType.User, id: "auditor" }]
      })
    ).rejects.toBeInstanceOf(ForbiddenRequestError);
  });

  it("refuses to save an Auditor as a deletion approver, naming them", async () => {
    const { resource } = setup([], [{ actorUserId: "auditor", actorGroupId: null, role: "auditor" }]);

    const result = resource.verifyPolicyActors!({
      projectId: "project",
      scopeId: applicationId,
      approvers: [{ type: ApproverType.User, id: "auditor" }],
      bypassers: []
    });

    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow(
      "Deletion approvers need an Admin or Operator role in the Application, so they can approve requests. These approvers are Auditors or aren't in the Application: users Ada Auditor."
    );
  });

  it("finds a pending deletion request undecidable once its only approver is an Auditor", async () => {
    const { resource } = setup([], [{ actorUserId: "auditor", actorGroupId: null, role: "auditor" }]);

    const undecidable = await resource.findUndecidableRequestIds!([
      {
        id: "request-1",
        projectId: "project",
        scopeId: applicationId,
        currentStep: 1,
        steps: [
          {
            stepNumber: 1,
            requiredApprovals: 1,
            approvers: [{ type: ApproverType.User, id: "auditor" }],
            approvals: []
          }
        ]
      }
    ] as never);

    expect(undecidable).toEqual(new Set(["request-1"]));
  });
});

describe("certDeletionApprovalResourceFactory.buildNotification", () => {
  const buildRequest = (requestData: Record<string, unknown>) =>
    ({
      id: "approval-1",
      type: ApprovalPolicyType.CertDeletion,
      organizationId: "org-1",
      requesterName: "Alice",
      requesterEmail: "alice@example.com",
      requestData: { requestData }
    }) as never;

  it("asks approvers to review a new deletion request, linking to it", async () => {
    const { resource } = setup();

    const notification = await resource.buildNotification!({
      event: ApprovalNotificationEvent.Requested,
      request: buildRequest({ commonName: "api.example.com", serialNumber: "0a1b" })
    });

    expect(notification?.inApp?.body).toBe("Alice asked to delete the certificate 'api.example.com'.");
    expect(notification?.inApp?.link).toBe(
      "https://app.example.com/organizations/org-1/cert-manager/approvals/approval-1?policyType=cert-deletion&from=root-requests"
    );
    expect(notification?.email?.substitutions.requestType).toBe("certificate deletion request");
  });

  it("names the certificate by its friendly name, then serial number, never leaving the name empty", async () => {
    const { resource } = setup();

    const named = await resource.buildNotification!({
      event: ApprovalNotificationEvent.Requested,
      request: buildRequest({ commonName: "", friendlyName: "edge-proxy", serialNumber: "0a1b" })
    });
    const unnamed = await resource.buildNotification!({
      event: ApprovalNotificationEvent.ApprovedActionFailed,
      request: buildRequest({ commonName: "", friendlyName: null, serialNumber: "0a1b" }),
      failureReason: "Certificate '0a1b' is now used by a code signing signer, so it wasn't deleted."
    });

    expect(named?.inApp?.body).toBe("Alice asked to delete the certificate 'edge-proxy'.");
    expect(unnamed?.inApp).toMatchObject({
      title: "Certificate Deletion Failed",
      body: "The approved deletion of the certificate '0a1b' didn't complete. Reason: Certificate '0a1b' is now used by a code signing signer, so it wasn't deleted."
    });
  });

  it("tells the requester who rejected the deletion, and why", async () => {
    const { resource } = setup();

    const notification = await resource.buildNotification!({
      event: ApprovalNotificationEvent.Rejected,
      request: buildRequest({ commonName: "api.example.com", serialNumber: "0a1b" }),
      decidedBy: "Bob Approver",
      comment: "Still in use."
    });

    expect(notification?.inApp).toMatchObject({
      title: "Certificate Deletion Request Rejected",
      body: "**Bob Approver** rejected your request to delete the certificate 'api.example.com'. Comment: \"Still in use.\""
    });
    expect(notification?.email).toMatchObject({
      subjectLine: "Certificate Deletion Request Rejected",
      substitutions: {
        decision: "rejected",
        requestType: "certificate deletion request",
        requestDescription: "request to delete the certificate 'api.example.com'",
        decidedBy: "Bob Approver",
        comment: "Still in use."
      }
    });
  });
});

describe("certDeletionApprovalResourceFactory.postApprovalRoutine", () => {
  it("deletes the certificate the approved request names", async () => {
    const { deps, resource } = setup();
    const request = { id: "approval-1" } as never;

    const reportFailure = vi.fn();

    await resource.postApprovalRoutine!(request, undefined, NO_READS, reportFailure);

    expect(deps.certificateService.deleteApprovedCertificate).toHaveBeenCalledWith(request, reportFailure);
  });
});
