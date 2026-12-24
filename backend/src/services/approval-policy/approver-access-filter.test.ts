import { randomUUID } from "node:crypto";

import { AccessScope, ResourceType } from "@app/db/schemas";
import { RESOURCE_SCOPE } from "@app/db/schemas/models";
import { FakeMembershipService } from "@app/domains/platform/access-control/ce/testing/fake-membership-service";
import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApproverType,
  TApprovalType
} from "@app/domains/platform/approvals/ce/module";
import { pamAccessApprovalResourceFactory } from "@app/ee/services/pam-access-request/pam-access-approval-resource";

import { certDeletionApprovalResourceFactory } from "./cert-deletion/cert-deletion-policy-factory";
import { certRequestApprovalResourceFactory } from "./cert-request/cert-request-policy-factory";
import { certRevocationApprovalResourceFactory } from "./cert-revocation/cert-revocation-policy-factory";
import { codeSigningApprovalResourceFactory } from "./code-signing/code-signing-policy-factory";
import { secretAccessApprovalGlobalResourceFactory } from "./secret-access/secret-access-policy-factory";

const APPLICATION = {
  scopeType: ApprovalPolicyScope.PkiApplication,
  resourceType: ResourceType.CertificateApplication
};

const TYPES = {
  [ApprovalPolicyType.CertRequest]: { factory: certRequestApprovalResourceFactory, ...APPLICATION },
  [ApprovalPolicyType.CertRevocation]: { factory: certRevocationApprovalResourceFactory, ...APPLICATION },
  [ApprovalPolicyType.CertDeletion]: { factory: certDeletionApprovalResourceFactory, ...APPLICATION },
  [ApprovalPolicyType.CertCodeSigning]: {
    factory: codeSigningApprovalResourceFactory,
    scopeType: ApprovalPolicyScope.Signer,
    resourceType: ResourceType.Signer
  },
  [ApprovalPolicyType.PamAccess]: {
    factory: pamAccessApprovalResourceFactory,
    scopeType: ApprovalPolicyScope.PamFolder,
    resourceType: ResourceType.PamFolder
  },
  [ApprovalPolicyType.SecretAccess]: {
    factory: secretAccessApprovalGlobalResourceFactory,
    scopeType: ApprovalPolicyScope.Project,
    resourceType: ResourceType.CertificateApplication
  }
} as const;

type TMember = { userId: string } | { groupId: string };

const setup = async (policyType: keyof typeof TYPES) => {
  const { factory, scopeType, resourceType } = TYPES[policyType];
  const membershipService = new FakeMembershipService();
  const { seed, transactionRunner, groupService, privilegeService } = membershipService.access;
  const type = factory({ membershipService, groupService, privilegeService } as never) as TApprovalType;
  const [orgId, projectId, resourceId, userId] = Array.from({ length: 4 }, () => randomUUID());
  const { id: groupId } = await seed.group({ orgId });
  await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId } });
  await seed.groupMember({ groupId, userId });

  const joinResource = (
    actor: TMember,
    { role = "operator", isActive = true, endsAt }: { role?: string; isActive?: boolean; endsAt?: Date } = {}
  ) =>
    seed.membership({
      scope: RESOURCE_SCOPE,
      orgId,
      projectId,
      resourceType,
      resourceId,
      actor,
      roles: [{ role, temporaryAccessEndTime: endsAt }],
      isActive
    });
  const joinProject = (actor: TMember, role = "member") =>
    seed.membership({ scope: AccessScope.Project, orgId, projectId, actor, roles: [{ role }] });

  const grantPrivilege = ({ endsAt }: { endsAt?: Date } = {}) =>
    transactionRunner.run(({ tx }) =>
      privilegeService.within(tx).createGrantPrivilege({
        projectId,
        userId,
        grantId: randomUUID(),
        name: "extra",
        packedRules: [],
        window: endsAt ? { range: "1h", startsAt: new Date(endsAt.getTime() - 3_600_000), endsAt } : null
      })
    );

  // The check runs before the lock and under it, and both must agree.
  const canDecide = async (named: { type: ApproverType; id: string }, { scoped = true } = {}) => {
    const args = {
      orgId,
      projectId,
      scopeType: scoped ? scopeType : null,
      scopeId: scoped ? resourceId : null,
      approvers: [named]
    };
    const before = await type.approvers.filterActiveApprovers(args);
    const underLock = await transactionRunner.run(({ tx }) => type.approvers.filterActiveApprovers({ ...args, tx }));
    expect(underLock).toEqual(before);
    return before.length > 0;
  };

  return {
    userId,
    groupId,
    joinResource,
    joinProject,
    grantPrivilege,
    privilegeService,
    canDecide,
    byUser: { type: ApproverType.User, id: userId },
    byGroup: { type: ApproverType.Group, id: groupId }
  };
};

const { CertRequest, CertRevocation, CertDeletion, CertCodeSigning, PamAccess, SecretAccess } = ApprovalPolicyType;

describe.each([CertRequest, CertRevocation, CertDeletion, CertCodeSigning, PamAccess] as const)(
  "%s approvers",
  (policyType) => {
    test("should drop an approver removed from the resource", async () => {
      const { joinResource, canDecide, byUser } = await setup(policyType);
      await joinResource({ userId: randomUUID() });

      expect(await canDecide(byUser)).toBe(false);
    });

    test("should keep an approver who is still a member", async () => {
      const { userId, joinResource, canDecide, byUser } = await setup(policyType);
      await joinResource({ userId });

      expect(await canDecide(byUser)).toBe(true);
    });

    test("should drop an approver whose membership is inactive", async () => {
      const { userId, joinResource, canDecide, byUser } = await setup(policyType);
      await joinResource({ userId }, { isActive: false });

      expect(await canDecide(byUser)).toBe(false);
    });

    test("should keep an approver whose access comes through a group", async () => {
      const { groupId, joinResource, canDecide, byUser, byGroup } = await setup(policyType);
      await joinResource({ groupId });

      expect([await canDecide(byUser), await canDecide(byGroup)]).toEqual([true, true]);
    });

    test("should drop a removed group, whatever access its members hold themselves", async () => {
      const { userId, joinResource, canDecide, byUser, byGroup } = await setup(policyType);
      await joinResource({ userId });

      expect([await canDecide(byUser), await canDecide(byGroup)]).toEqual([true, false]);
    });
  }
);

describe("Auditors", () => {
  test.each([CertRevocation, CertDeletion, CertCodeSigning] as const)(
    "should not approve %s, directly or as a group",
    async (policyType) => {
      const { userId, groupId, joinResource, canDecide, byUser, byGroup } = await setup(policyType);
      await joinResource({ userId }, { role: "auditor" });
      await joinResource({ groupId }, { role: "auditor" });

      expect([await canDecide(byUser), await canDecide(byGroup)]).toEqual([false, false]);
    }
  );

  test("should still approve through a group that holds an approving role", async () => {
    const { userId, groupId, joinResource, canDecide, byUser } = await setup(CertRevocation);
    await joinResource({ userId }, { role: "auditor" });
    await joinResource({ groupId });

    expect(await canDecide(byUser)).toBe(true);
  });

  test("should approve issuance, which any Application role can", async () => {
    const { userId, joinResource, canDecide, byUser } = await setup(CertRequest);
    await joinResource({ userId }, { role: "auditor" });

    expect(await canDecide(byUser)).toBe(true);
  });
});

describe("PAM folder approvers", () => {
  test.each([
    ["ended", -60_000, false],
    ["still running", 60_000, true]
  ])("should count a temporary role that is %s accordingly", async (_label, offsetMs, expected) => {
    const { userId, joinResource, canDecide, byUser } = await setup(PamAccess);
    await joinResource({ userId }, { endsAt: new Date(Date.now() + offsetMs) });

    expect(await canDecide(byUser)).toBe(expected);
  });
});

describe("Approvers judged by their project membership", () => {
  test.each([CertRequest, SecretAccess] as const)("should need a role with access for %s", async (policyType) => {
    const { userId, joinProject, canDecide, byUser } = await setup(policyType);
    expect(await canDecide(byUser, { scoped: false })).toBe(false);

    await joinProject({ userId }, "no-access");
    expect(await canDecide(byUser, { scoped: false })).toBe(false);

    await joinProject({ userId });
    expect(await canDecide(byUser, { scoped: false })).toBe(true);
  });

  test.each([CertRequest, SecretAccess] as const)(
    "should keep a %s group that never needed a membership",
    async (policyType) => {
      const { canDecide, byGroup } = await setup(policyType);

      expect(await canDecide(byGroup, { scoped: false })).toBe(true);
    }
  );
});

describe("Secret access reviewers holding an additional privilege", () => {
  test.each(["directly", "through a group"])("should count one holding no-access %s", async (via) => {
    const { userId, groupId, joinProject, grantPrivilege, canDecide, byUser } = await setup(SecretAccess);
    await joinProject(via === "directly" ? { userId } : { groupId }, "no-access");
    await grantPrivilege();

    expect(await canDecide(byUser, { scoped: false })).toBe(true);
  });

  test("should not count an expired privilege", async () => {
    const { userId, joinProject, grantPrivilege, canDecide, byUser } = await setup(SecretAccess);
    await joinProject({ userId }, "no-access");
    await grantPrivilege({ endsAt: new Date(Date.now() - 60_000) });

    expect(await canDecide(byUser, { scoped: false })).toBe(false);
  });

  test("should not count someone who is no longer a member", async () => {
    const { grantPrivilege, canDecide, byUser } = await setup(SecretAccess);
    await grantPrivilege();

    expect(await canDecide(byUser, { scoped: false })).toBe(false);
  });

  test("should not look privileges up for a reviewer whose role already approves", async () => {
    const { userId, joinProject, privilegeService, canDecide, byUser } = await setup(SecretAccess);
    const lookUp = vi.spyOn(privilegeService, "findUserIdsWithActivePrivilege");
    await joinProject({ userId });

    expect(await canDecide(byUser, { scoped: false })).toBe(true);
    expect(lookUp).not.toHaveBeenCalled();
  });

  test("should not count for issuance, which goes by role alone", async () => {
    const { userId, joinProject, grantPrivilege, canDecide, byUser } = await setup(CertRequest);
    await joinProject({ userId }, "no-access");
    await grantPrivilege();

    expect(await canDecide(byUser, { scoped: false })).toBe(false);
  });
});

describe("Requests without the scope their type judges approvers by", () => {
  test("should leave a signing request with no signer to its saved approvers", async () => {
    const { canDecide, byUser } = await setup(CertCodeSigning);

    expect(await canDecide(byUser, { scoped: false })).toBe(true);
  });

  test.each([CertRevocation, CertDeletion, PamAccess] as const)("should let nobody decide %s", async (policyType) => {
    const { userId, joinResource, canDecide, byUser } = await setup(policyType);
    await joinResource({ userId });

    expect(await canDecide(byUser, { scoped: false })).toBe(false);
  });
});

describe("Refusals", () => {
  test("should tell an issuance approver what they lost, by what the request belongs to", () => {
    const { refusals } = certRequestApprovalResourceFactory({} as never).approvers;
    const refusalsFor = (scopeId: string | null) =>
      (refusals as Extract<typeof refusals, (target: never) => unknown>)({
        orgId: "org",
        projectId: "project",
        scopeType: scopeId && ApprovalPolicyScope.PkiApplication,
        scopeId
      });

    expect(refusalsFor("application")).toEqual({
      noAccess: "You can't review this request because you're no longer a member of its Application.",
      groupLostAccess:
        "You can't review this request because the group that names you as an approver is no longer in its Application."
    });
    expect(refusalsFor(null)).toEqual({
      noAccess: "You can't review this request because you no longer have access to Certificate Manager."
    });
  });
});

test("should look up the groups of every user without a direct role in one read", async () => {
  // Setup
  const membershipService = new FakeMembershipService();
  const { seed, groupService } = membershipService.access;
  const findGroupIds = vi.spyOn(groupService, "findGroupIdsByUserInOrg");
  const type = codeSigningApprovalResourceFactory({ membershipService, groupService } as never);
  const [orgId, projectId, signerId, inGroup, outsider] = Array.from({ length: 5 }, () => randomUUID());
  const { id: groupId } = await seed.group({ orgId });
  await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId } });
  await seed.groupMember({ groupId, userId: inGroup });
  await seed.membership({
    scope: RESOURCE_SCOPE,
    orgId,
    projectId,
    resourceType: ResourceType.Signer,
    resourceId: signerId,
    actor: { groupId },
    roles: [{ role: "operator" }]
  });

  // Action
  const active = await type.approvers.filterActiveApprovers({
    orgId,
    projectId,
    scopeType: ApprovalPolicyScope.Signer,
    scopeId: signerId,
    approvers: [inGroup, outsider].map((id) => ({ type: ApproverType.User, id }))
  });

  // Assert
  expect(active.map(({ id }) => id)).toEqual([inGroup]);
  expect(findGroupIds).toHaveBeenCalledOnce();
});
