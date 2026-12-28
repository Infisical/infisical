import { describe, expect, it, vi } from "vitest";

import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApproverType
} from "@app/domains/platform/approvals/ce/module";
import { actionOutcomeOf } from "@app/domains/platform/approvals/ce/testing/outcome-of";
import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { SmtpTemplates } from "@app/services/smtp/smtp-service";

import { certRevocationApprovalResourceFactory } from "./cert-revocation-policy-factory";

const NO_READS = {} as never;

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.example.com" })
}));

const applicationId = "6f1c1f1e-3a51-4b7e-9d7e-6c6d7f0b1a01";
const otherApplicationId = "6f1c1f1e-3a51-4b7e-9d7e-6c6d7f0b1a02";

const makePolicy = (overrides: Record<string, unknown>) => ({
  id: "policy",
  isActive: true,
  scopeType: ApprovalPolicyScope.PkiApplication,
  scopeId: applicationId,
  conditions: { version: 1, conditions: [{ profileNames: ["prod-tls"] }] },
  steps: [],
  ...overrides
});

const primaryDb = { node: "primary" };

type TTestMembership = {
  id?: string;
  actorUserId: string | null;
  actorGroupId: string | null;
  isActive: boolean;
  role?: string;
};

type TOrgAccess = {
  deactivated?: string[];
  invited?: string[];
  viaLinkedGroupOnly?: string[];
  subOrgOf?: string;
  deactivatedInRoot?: string[];
};

// Every user has an active, accepted organization membership of their own, except those listed in the last argument:
// `viaLinkedGroupOnly` users have no row of their own and reach the organization through a group linked into it.
// With `subOrgOf`, the organization is a sub-org of that root, where everyone is active except `deactivatedInRoot`.
const setup = (
  policies: unknown[],
  memberships: TTestMembership[] = [],
  groupLinks: { userId: string; groupId: string }[] = [],
  { deactivated = [], invited = [], viaLinkedGroupOnly = [], subOrgOf, deactivatedInRoot = [] }: TOrgAccess = {}
) => {
  const withIds = memberships.map((m, i) => ({ ...m, id: m.id ?? `membership-${i}`, scopeOrgId: "org-1" }));
  const ownOrgRows = (userIds: string[]) =>
    userIds
      .filter((userId) => !viaLinkedGroupOnly.includes(userId))
      .map((actorUserId) => ({
        actorUserId,
        isActive: !deactivated.includes(actorUserId),
        status: invited.includes(actorUserId) ? OrgMembershipStatus.Invited : OrgMembershipStatus.Accepted
      }));
  const deps = {
    membershipDAL: {
      find: vi
        .fn()
        .mockImplementation(
          async (filter: { scope: string; isActive?: boolean; status?: string; $in?: { actorUserId?: string[] } }) =>
            filter.scope === AccessScope.Organization
              ? ownOrgRows(filter.$in?.actorUserId ?? []).filter(
                  (row) =>
                    (filter.isActive === undefined || row.isActive === filter.isActive) &&
                    (filter.status === undefined || row.status === filter.status)
                )
              : withIds
        )
    },
    orgDAL: {
      findMembership: vi
        .fn()
        .mockImplementation(async (filter: { $in: { actorUserId: string[] } }) => ownOrgRows(filter.$in.actorUserId)),
      findActorsWithActiveOrgAccess: vi
        .fn()
        .mockImplementation(async ({ orgId, userIds }: { orgId: string; userIds: string[] }) => ({
          userIds: new Set(
            userIds.filter((userId) =>
              subOrgOf && orgId === subOrgOf ? !deactivatedInRoot.includes(userId) : viaLinkedGroupOnly.includes(userId)
            )
          ),
          identityIds: new Set()
        })),
      findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: subOrgOf ?? null }),
      primaryNode: vi.fn().mockReturnValue(primaryDb)
    },
    userDAL: {
      find: vi.fn().mockImplementation(async ({ $in }: { $in: { id: string[] } }) =>
        $in.id.map((id) => ({
          id,
          isAccepted: true,
          firstName: id === "auditor" ? "Ada" : null,
          lastName: id === "auditor" ? "Auditor" : null,
          email: `${id}@example.com`,
          username: id === "sso-auditor" ? "sso-handle" : `${id}@example.com`
        }))
      )
    },
    groupDAL: {
      find: vi
        .fn()
        .mockImplementation(async ({ $in }: { $in: { id: string[] } }) =>
          $in.id.map((id) => ({ id, name: `${id} name` }))
        )
    },
    membershipService: {
      getMembersByActors: vi.fn(async (_scope: unknown, actors: { id: string }[]) =>
        withIds
          .filter((m) => actors.some((actor) => actor.id === (m.actorUserId ?? m.actorGroupId)))
          .map((m) => ({ isActive: m.isActive, viaGroupId: m.actorGroupId, roles: [{ role: m.role ?? "operator" }] }))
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
    userGroupMembershipDAL: {
      find: vi
        .fn()
        .mockImplementation(async ({ $in }: { $in: { userId?: string[]; groupId: string[] } }) =>
          groupLinks.filter((l) => (!$in.userId || $in.userId.includes(l.userId)) && $in.groupId.includes(l.groupId))
        )
    },
    licenseService: { getPlan: vi.fn() },
    certificateService: { revokeApprovedCertificate: vi.fn().mockResolvedValue(undefined) }
  };
  const reads = {
    listPolicies: vi
      .fn()
      .mockImplementation(async (filter: { scopeType: string; scopeId: string }) =>
        (policies as { scopeType: string | null; scopeId: string | null }[]).filter(
          (p) => p.scopeType === filter.scopeType && p.scopeId === filter.scopeId
        )
      ),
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
  return { deps, reads, resource: certRevocationApprovalResourceFactory(deps as never) };
};

describe("certRevocationApprovalResourceFactory policy.match", () => {
  it("matches the Application's active policy that lists the certificate's profile", async () => {
    const { reads, resource } = setup([
      makePolicy({ id: "other-app", scopeId: otherApplicationId }),
      makePolicy({ id: "inactive", isActive: false }),
      makePolicy({ id: "legacy", scopeType: null, scopeId: null }),
      makePolicy({ id: "other-profile", conditions: { version: 1, conditions: [{ profileNames: ["dev-tls"] }] } }),
      makePolicy({ id: "match" })
    ]);

    const policy = await resource.policy.match(reads, "project", { profileName: "prod-tls", applicationId });

    expect(policy?.id).toBe("match");
    expect(reads.listPolicies).toHaveBeenCalledWith(
      {
        type: ApprovalPolicyType.CertRevocation,
        projectId: "project",
        scopeType: ApprovalPolicyScope.PkiApplication,
        scopeId: applicationId
      },
      { readFrom: ReadFrom.Primary }
    );
  });

  it("matches nothing when no policy lists the certificate's profile", async () => {
    const { reads, resource } = setup([makePolicy({})]);

    const policy = await resource.policy.match(reads, "project", { profileName: "dev-tls", applicationId });

    expect(policy).toBeNull();
  });

  it("keeps only the approvers who can approve now on each step", async () => {
    const { reads, resource } = setup(
      [
        makePolicy({
          id: "match",
          steps: [
            {
              requiredApprovals: 1,
              approvers: [
                { type: ApproverType.User, id: "operator" },
                { type: ApproverType.User, id: "auditor" },
                { type: ApproverType.Group, id: "auditor-group" },
                { type: ApproverType.User, id: "removed" }
              ]
            },
            { requiredApprovals: 1, approvers: [{ type: ApproverType.Group, id: "operator-group" }] }
          ]
        })
      ],
      [
        { actorUserId: "operator", actorGroupId: null, isActive: true },
        { actorUserId: "auditor", actorGroupId: null, isActive: true, role: "auditor" },
        { actorUserId: null, actorGroupId: "auditor-group", isActive: true, role: "auditor" },
        { actorUserId: null, actorGroupId: "operator-group", isActive: true }
      ]
    );

    const policy = await resource.policy.match(reads, "project", { profileName: "prod-tls", applicationId });

    expect(policy?.steps.map((step) => step.approvers)).toEqual([
      [{ type: ApproverType.User, id: "operator" }],
      [{ type: ApproverType.Group, id: "operator-group" }]
    ]);
  });

  it("counts each step's distinct people who can approve, expanding groups and skipping deactivated members", async () => {
    const { deps, reads, resource } = setup(
      [
        makePolicy({
          id: "match",
          steps: [
            {
              requiredApprovals: 1,
              approvers: [
                { type: ApproverType.User, id: "operator" },
                { type: ApproverType.User, id: "operator" },
                { type: ApproverType.Group, id: "operator-group" }
              ]
            },
            { requiredApprovals: 1, approvers: [{ type: ApproverType.Group, id: "empty-group" }] },
            { requiredApprovals: 1, approvers: [{ type: ApproverType.User, id: "deactivated" }] }
          ]
        })
      ],
      [
        { actorUserId: "operator", actorGroupId: null, isActive: true },
        { actorUserId: "deactivated", actorGroupId: null, isActive: true },
        { actorUserId: null, actorGroupId: "operator-group", isActive: true },
        { actorUserId: null, actorGroupId: "empty-group", isActive: true }
      ],
      [
        { userId: "operator", groupId: "operator-group" },
        { userId: "member", groupId: "operator-group" },
        { userId: "deactivated", groupId: "operator-group" }
      ],
      { deactivated: ["deactivated"] }
    );

    const policy = await resource.policy.match(reads, "project", { profileName: "prod-tls", applicationId });

    expect(policy?.steps.map((step) => ("approverCount" in step ? step.approverCount : undefined))).toEqual([2, 0, 0]);
    expect(deps.membershipDAL.find).toHaveBeenCalledWith(
      expect.objectContaining({ scope: AccessScope.Organization, scopeOrgId: "org-1", isActive: true }),
      { tx: primaryDb }
    );
  });
});

describe("certRevocationApprovalResourceFactory organization access of approvers", () => {
  const operatorGroup = { actorUserId: null, actorGroupId: "operator-group", isActive: true };

  const evaluate = async (
    approvers: { type: ApproverType; id: string }[],
    memberships: TTestMembership[],
    groupLinks: { userId: string; groupId: string }[],
    orgAccess: TOrgAccess
  ) => {
    const { deps, reads, resource } = setup(
      [makePolicy({ id: "match", steps: [{ requiredApprovals: 1, approvers }] })],
      memberships,
      groupLinks,
      orgAccess
    );
    const policy = await resource.policy.match(reads, "project", { profileName: "prod-tls", applicationId });
    const undecidable = (
      await resource.decision.findBlockedRequestIds?.([
        {
          id: "request-1",
          projectId: "project",
          scopeId: applicationId,
          currentStep: 1,
          steps: [{ stepNumber: 1, requiredApprovals: 1, approvers, approvals: [] }]
        }
      ] as never)
    )?.has("request-1");
    const [step] = policy?.steps ?? [];
    return {
      approverCount: step && "approverCount" in step ? step.approverCount : undefined,
      undecidable,
      deps,
      resource
    };
  };

  it("counts a sub-org user named directly who reaches the organization only through a linked group", async () => {
    const approvers = [{ type: ApproverType.User, id: "sub-org-user" }];
    const { approverCount, undecidable, deps } = await evaluate(
      approvers,
      [{ actorUserId: "sub-org-user", actorGroupId: null, isActive: true }],
      [],
      { viaLinkedGroupOnly: ["sub-org-user"] }
    );

    expect(approverCount).toBe(1);
    expect(undecidable).toBe(false);
    expect(deps.orgDAL.findMembership).toHaveBeenCalledWith(expect.anything(), { tx: primaryDb });
  });

  it("doesn't count a user named directly who was invited and hasn't accepted", async () => {
    const { approverCount, undecidable } = await evaluate(
      [{ type: ApproverType.User, id: "invited" }],
      [{ actorUserId: "invited", actorGroupId: null, isActive: true }],
      [],
      { invited: ["invited"] }
    );

    expect(approverCount).toBe(0);
    expect(undecidable).toBe(true);
  });

  it("doesn't count a group entry's members who lack an accepted organization membership of their own", async () => {
    const { approverCount, undecidable } = await evaluate(
      [{ type: ApproverType.Group, id: "operator-group" }],
      [operatorGroup],
      [
        { userId: "sub-org-user", groupId: "operator-group" },
        { userId: "invited", groupId: "operator-group" }
      ],
      { viaLinkedGroupOnly: ["sub-org-user"], invited: ["invited"] }
    );

    expect(approverCount).toBe(0);
    expect(undecidable).toBe(true);
  });

  describe("in a sub-organization", () => {
    it("doesn't count a user named directly whose root organization membership was deactivated", async () => {
      const { approverCount, undecidable } = await evaluate(
        [{ type: ApproverType.User, id: "sub-org-user" }],
        [{ actorUserId: "sub-org-user", actorGroupId: null, isActive: true }],
        [],
        { subOrgOf: "root-org", deactivatedInRoot: ["sub-org-user"] }
      );

      expect(approverCount).toBe(0);
      expect(undecidable).toBe(true);
    });

    it("doesn't count a group entry's member whose root organization membership was deactivated", async () => {
      const { approverCount, undecidable } = await evaluate(
        [{ type: ApproverType.Group, id: "operator-group" }],
        [operatorGroup],
        [{ userId: "sub-org-user", groupId: "operator-group" }],
        { subOrgOf: "root-org", deactivatedInRoot: ["sub-org-user"] }
      );

      expect(approverCount).toBe(0);
      expect(undecidable).toBe(true);
    });

    it("counts an approver who is active in both the sub-org and its root organization, reading the primary", async () => {
      const { approverCount, undecidable, deps } = await evaluate(
        [{ type: ApproverType.User, id: "sub-org-user" }],
        [{ actorUserId: "sub-org-user", actorGroupId: null, isActive: true }],
        [],
        { subOrgOf: "root-org", deactivatedInRoot: ["someone-else"] }
      );

      expect(approverCount).toBe(1);
      expect(undecidable).toBe(false);
      expect(deps.orgDAL.findActorsWithActiveOrgAccess).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: "root-org" }),
        primaryDb
      );
    });
  });
});

describe("certRevocationApprovalResourceFactory.findUndecidableRequestIds", () => {
  const operator = { actorUserId: "operator", actorGroupId: null, isActive: true };
  const other = { actorUserId: "other", actorGroupId: null, isActive: true };
  const demoted = { actorUserId: "demoted", actorGroupId: null, isActive: true, role: "auditor" };
  const user = (id: string) => ({ type: ApproverType.User, id });

  const step = (
    stepNumber: number,
    requiredApprovals: number,
    approvers: { type: ApproverType; id: string }[],
    approvedBy: string[] = []
  ) => ({
    stepNumber,
    requiredApprovals,
    approvers,
    approvals: approvedBy.map((approverUserId) => ({ approverUserId }))
  });

  const check = async (
    memberships: TTestMembership[],
    steps: ReturnType<typeof step>[],
    { currentStep = 1, groupLinks = [] as { userId: string; groupId: string }[] } = {}
  ) => {
    const { deps, resource } = setup([], memberships, groupLinks);
    const request = { id: "request-1", projectId: "project", scopeId: applicationId, currentStep, steps };
    const undecidable = (await resource.decision.findBlockedRequestIds?.([request] as never))?.has("request-1");
    return { undecidable, deps };
  };

  it("is undecidable once the step in progress's only approver is demoted to Auditor", async () => {
    const { undecidable } = await check([demoted], [step(1, 1, [user("demoted")])]);
    expect(undecidable).toBe(true);
  });

  it("is still decidable while another approver on the step in progress can approve", async () => {
    const { undecidable, deps } = await check([demoted, other], [step(1, 1, [user("demoted"), user("other")])]);
    expect(undecidable).toBe(false);
    expect(deps.membershipDAL.find).toHaveBeenCalledWith(expect.anything(), { tx: primaryDb });
  });

  it("is undecidable when the one approval still needed has nobody left who hasn't voted", async () => {
    const { undecidable } = await check([other, demoted], [step(1, 2, [user("other"), user("demoted")], ["other"])]);
    expect(undecidable).toBe(true);
  });

  it("is still decidable when someone who hasn't voted can give the approval still needed", async () => {
    const { undecidable } = await check([other, operator], [step(1, 2, [user("other"), user("operator")], ["other"])]);
    expect(undecidable).toBe(false);
  });

  it("is undecidable when a later step's only approver is a group with no members", async () => {
    const { undecidable } = await check(
      [other, { actorUserId: null, actorGroupId: "empty-group", isActive: true }],
      [step(1, 1, [user("other")]), step(2, 1, [{ type: ApproverType.Group, id: "empty-group" }])]
    );
    expect(undecidable).toBe(true);
  });

  it("ignores a completed step whose approvers have since lost their role", async () => {
    const { undecidable } = await check(
      [demoted, other],
      [step(1, 1, [user("demoted")], ["demoted"]), step(2, 1, [user("other")])],
      {
        currentStep: 2
      }
    );
    expect(undecidable).toBe(false);
  });
});

describe("certRevocationApprovalResourceFactory runAfterCommit", () => {
  it("revokes the certificate the approved request names", async () => {
    const { deps, resource } = setup([]);
    const request = { id: "approval-1", requestData: { requestData: { certificateId: "cert-1" } } } as never;

    const reportFailure = vi.fn();

    await actionOutcomeOf(resource).runAfterCommit(request, undefined, NO_READS, reportFailure);

    expect(deps.certificateService.revokeApprovedCertificate).toHaveBeenCalledWith(request, reportFailure);
  });
});

describe("certRevocationApprovalResourceFactory notification", () => {
  const request = {
    id: "approval-1",
    type: "cert-revocation",
    organizationId: "org-1",
    requesterName: "Alice",
    requesterEmail: "alice@example.com",
    requestData: { requestData: { commonName: "api.example.com" } }
  } as never;

  it("asks approvers to review a new revocation request, naming the certificate", async () => {
    const { resource } = setup([]);

    const notification = await resource.messages!.notification!({
      event: ApprovalNotificationEvent.Requested,
      request
    });

    expect(notification?.inApp?.body).toContain("api.example.com");
    expect(notification?.inApp?.link).toContain("/cert-manager/approvals/approval-1?policyType=cert-revocation");
    expect(notification?.email?.substitutions.requestType).toBe("certificate revocation request");
  });

  it("tells everyone involved that an approved revocation didn't complete, and why, without guessing the certificate's state", async () => {
    const { resource } = setup([]);

    const notification = await resource.messages!.notification!({
      event: ApprovalNotificationEvent.ApprovedActionFailed,
      request,
      failureReason: "AWS PCA timed out"
    });

    expect(notification?.inApp?.body).toBe(
      "The approved revocation of the certificate 'api.example.com' didn't complete. Reason: AWS PCA timed out"
    );
    expect(notification?.inApp?.link).toContain("/cert-manager/approvals/approval-1?policyType=cert-revocation");
  });

  describe("for a certificate with no common name", () => {
    const unnamedRequest = {
      id: "approval-1",
      type: "cert-revocation",
      organizationId: "org-1",
      requesterName: "Alice",
      requesterEmail: "alice@example.com",
      requestData: { requestData: { commonName: "", serialNumber: "0a1b" } }
    } as never;

    it("names the certificate by its serial number in the review request", async () => {
      const { resource } = setup([]);

      const notification = await resource.messages!.notification!({
        event: ApprovalNotificationEvent.Requested,
        request: unnamedRequest
      });

      expect(notification?.inApp?.body).toBe("Alice asked to revoke the certificate '0a1b'.");
    });

    it("names the certificate by its serial number in the failure notice", async () => {
      const { resource } = setup([]);

      const notification = await resource.messages!.notification!({
        event: ApprovalNotificationEvent.ApprovedActionFailed,
        request: unnamedRequest,
        failureReason: "AWS PCA timed out"
      });

      expect(notification?.inApp?.body).toBe(
        "The approved revocation of the certificate '0a1b' didn't complete. Reason: AWS PCA timed out"
      );
    });
  });

  it("tells the requester who approved the revocation, linking to the request", async () => {
    const { resource } = setup([]);

    const notification = await resource.messages!.notification!({
      event: ApprovalNotificationEvent.Approved,
      request,
      decidedBy: "Bob Approver"
    });

    expect(notification?.inApp).toEqual({
      type: NotificationType.ACCESS_APPROVAL_REQUEST_UPDATED,
      title: "Certificate Revocation Request Approved",
      body: "**Bob Approver** approved your request to revoke the certificate 'api.example.com'.",
      link: "https://app.example.com/organizations/org-1/cert-manager/approvals/approval-1?policyType=cert-revocation&from=root-requests"
    });
    expect(notification?.email?.template).toBe(SmtpTemplates.PkiApprovalRequestDecided);
  });
});

describe("certRevocationApprovalResourceFactory approvers.describeIneligible", () => {
  it("names the Application's members and gives outsiders' IDs back", async () => {
    const { deps, resource } = setup(
      [],
      [
        { actorUserId: "auditor", actorGroupId: null, isActive: true, role: "auditor" },
        { actorUserId: "sso-auditor", actorGroupId: null, isActive: true, role: "auditor" },
        { actorUserId: null, actorGroupId: "auditor-group", isActive: true, role: "auditor" }
      ]
    );

    const message = await resource.approvers.describeIneligible!({
      projectId: "project",
      scopeId: applicationId,
      as: "approver",
      ineligible: [
        { type: ApproverType.User, id: "auditor" },
        { type: ApproverType.User, id: "sso-auditor" },
        { type: ApproverType.User, id: "outsider" },
        { type: ApproverType.Group, id: "auditor-group" },
        { type: ApproverType.Group, id: "outsider-group" }
      ]
    });

    expect(message).toBe(
      "Revocation approvers need an Admin or Operator role in the Application, so they can approve requests. These approvers are Auditors or aren't in the Application: users Ada Auditor, sso-handle, outsider; groups auditor-group name, outsider-group."
    );
    const lookups = [...deps.userDAL.find.mock.calls, ...deps.groupDAL.find.mock.calls] as [
      { $in: { id: string[] } }
    ][];
    const lookedUp = lookups.flatMap(([filter]) => filter.$in.id);
    expect(lookedUp).not.toContain("outsider");
    expect(lookedUp).not.toContain("outsider-group");
  });
});
