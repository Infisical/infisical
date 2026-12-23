import { randomUUID } from "node:crypto";

import { AccessScope, ResourceType } from "@app/db/schemas";
import { RESOURCE_SCOPE } from "@app/db/schemas/models";
import { FakeMembershipService } from "@app/domains/platform/access-control/ce/testing/fake-membership-service";
import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApproverType,
  TApprovalType
} from "@app/domains/platform/approvals/ce/module";
import { ForbiddenRequestError } from "@app/lib/errors";

import { certRequestApprovalResourceFactory } from "../cert-request/cert-request-policy-factory";
import { codeSigningApprovalResourceFactory } from "../code-signing/code-signing-policy-factory";

const { Approved, Rejected } = ApprovalRequestApprovalDecision;

const TYPES = {
  [ApprovalPolicyType.CertRequest]: {
    factory: certRequestApprovalResourceFactory,
    scopeType: ApprovalPolicyScope.PkiApplication,
    resourceType: ResourceType.CertificateApplication
  },
  [ApprovalPolicyType.CertCodeSigning]: {
    factory: codeSigningApprovalResourceFactory,
    scopeType: ApprovalPolicyScope.Signer,
    resourceType: ResourceType.Signer
  }
} as const;

type TMember = { userId: string } | { groupId: string };

const setup = (policyType: keyof typeof TYPES) => {
  const { factory, scopeType, resourceType } = TYPES[policyType];
  const membershipService = new FakeMembershipService();
  const { seed, transactionRunner } = membershipService.access;
  const type = factory({ membershipService } as never) as TApprovalType;
  const [orgId, projectId, resourceId, userId, groupId] = Array.from({ length: 5 }, () => randomUUID());

  const joinResource = (actor: TMember, role = "operator", isActive = true) =>
    seed.membership({
      scope: RESOURCE_SCOPE,
      orgId,
      projectId,
      resourceType,
      resourceId,
      actor,
      roles: [{ role }],
      isActive
    });
  const joinProject = (actor: TMember, role = "member") =>
    seed.membership({ scope: AccessScope.Project, orgId, projectId, actor, roles: [{ role }] });

  // Both hooks must agree, so every case runs before the lock and under it.
  const review = async ({
    named,
    groups = [],
    decision = Approved,
    scoped = true
  }: {
    named: { type: ApproverType; id: string }[];
    groups?: string[];
    decision?: ApprovalRequestApprovalDecision;
    scoped?: boolean;
  }) => {
    const args = {
      request: {
        organizationId: orgId,
        projectId,
        scopeType: scoped ? scopeType : null,
        scopeId: scoped ? resourceId : null
      } as never,
      decision,
      actor: { id: userId } as never,
      userGroupIds: new Set(groups),
      stepApprovers: named
    };
    const outcome = (run: Promise<void>) =>
      run.then(
        () => "allowed",
        (error: Error) => {
          expect(error).toBeInstanceOf(ForbiddenRequestError);
          return error.message;
        }
      );
    const before = await outcome(type.assertCanReview!({ ...args, reads: {} as never }));
    const underLock = await outcome(transactionRunner.run(({ tx }) => type.assertCanReviewWithin!(tx, args)));
    expect(underLock).toBe(before);
    return before;
  };

  return {
    userId,
    groupId,
    joinResource,
    joinProject,
    review,
    byUser: [{ type: ApproverType.User, id: userId }],
    byGroup: [{ type: ApproverType.Group, id: groupId }]
  };
};

const NOT_IN_APPLICATION = "You can't review this request because you're no longer a member of its Application.";
const GROUP_NOT_IN_APPLICATION =
  "You can't review this request because the group that names you as an approver is no longer in its Application.";
const NO_SIGNER_ROLE =
  "You can't review this request because you no longer have a role on its signer that can approve requests.";
const GROUP_NO_SIGNER_ROLE =
  "You can't review this request because the group that names you as an approver no longer has a role on its signer that can approve requests.";

describe.each([
  [ApprovalPolicyType.CertRequest, NOT_IN_APPLICATION, GROUP_NOT_IN_APPLICATION],
  [ApprovalPolicyType.CertCodeSigning, NO_SIGNER_ROLE, GROUP_NO_SIGNER_ROLE]
] as const)("%s approvers named on a pending request", (policyType, noAccess, groupLostAccess) => {
  test.each([Approved, Rejected])("should refuse a removed approver's %s decision", async (decision) => {
    const { joinResource, review, byUser } = setup(policyType);
    await joinResource({ userId: randomUUID() });

    expect(await review({ named: byUser, decision })).toBe(noAccess);
  });

  test("should let an approver who is still a member decide", async () => {
    const { userId, joinResource, review, byUser } = setup(policyType);
    await joinResource({ userId });

    expect(await review({ named: byUser })).toBe("allowed");
  });

  test("should refuse an approver whose membership is inactive", async () => {
    const { userId, joinResource, review, byUser } = setup(policyType);
    await joinResource({ userId }, "operator", false);

    expect(await review({ named: byUser })).toBe(noAccess);
  });

  test("should let an approver decide while their access comes through a group", async () => {
    const { groupId, joinResource, review, byUser, byGroup } = setup(policyType);
    await joinResource({ groupId });

    expect(await review({ named: byUser, groups: [groupId] })).toBe("allowed");
    expect(await review({ named: byGroup, groups: [groupId] })).toBe("allowed");
  });

  test("should refuse a user named only through a removed group, even with a role of their own", async () => {
    const { userId, groupId, joinResource, review, byGroup } = setup(policyType);
    await joinResource({ userId });

    expect(await review({ named: byGroup, groups: [groupId] })).toBe(groupLostAccess);
  });
});

describe("Auditors named on a pending request", () => {
  test("should refuse an approver demoted to Auditor on the signer, directly or as a group", async () => {
    const { userId, groupId, joinResource, review, byUser, byGroup } = setup(ApprovalPolicyType.CertCodeSigning);
    await joinResource({ userId }, "auditor");
    await joinResource({ groupId }, "auditor");

    expect(await review({ named: byUser })).toBe(NO_SIGNER_ROLE);
    expect(await review({ named: byGroup, groups: [groupId] })).toBe(NO_SIGNER_ROLE);
  });

  test("should still let an Application Auditor decide on issuance, which any role can approve", async () => {
    const { userId, joinResource, review, byUser } = setup(ApprovalPolicyType.CertRequest);
    await joinResource({ userId }, "auditor");

    expect(await review({ named: byUser })).toBe("allowed");
  });
});

describe("Requests with no Application or signer", () => {
  test("should judge an issuance approver by their Certificate Manager membership", async () => {
    const { userId, joinProject, review, byUser } = setup(ApprovalPolicyType.CertRequest);
    const noAccess = "You can't review this request because you no longer have access to Certificate Manager.";

    expect(await review({ named: byUser, scoped: false })).toBe(noAccess);
    await joinProject({ userId });
    expect(await review({ named: byUser, scoped: false })).toBe("allowed");
  });

  test("should refuse an issuance approver whose only role is No Access", async () => {
    const { userId, joinProject, review, byUser } = setup(ApprovalPolicyType.CertRequest);
    await joinProject({ userId }, "no-access");

    expect(await review({ named: byUser, scoped: false })).toContain("no longer have access to Certificate Manager");
  });

  test("should keep an issuance group approver that never needed a membership", async () => {
    const { groupId, review, byGroup } = setup(ApprovalPolicyType.CertRequest);

    expect(await review({ named: byGroup, groups: [groupId], scoped: false })).toBe("allowed");
  });

  test("should leave a signing request with no signer to its saved approvers", async () => {
    const { review, byUser } = setup(ApprovalPolicyType.CertCodeSigning);

    expect(await review({ named: byUser, scoped: false })).toBe("allowed");
  });
});
