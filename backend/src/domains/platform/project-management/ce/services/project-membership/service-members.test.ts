import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { AccessScope, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { PERMISSION_BOUNDARY_ERROR_NAME, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TRoleInput } from "@app/domains/platform/access-control/ce/module";
import { enterprisePlan } from "@app/domains/platform/license/ce/testing/test-features";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { ProjectMemberKind } from "../../models/project-member-rules";
import { buildProjectManagement } from "../../testing/build-project-management";

const permanent = (role: string): TRoleInput => ({ role, isTemporary: false });

const arrange = async ({
  type = ProjectType.SecretManager,
  actorRoles = [{ role: ProjectMembershipRole.Admin }],
  shouldUseNewPrivilegeSystem = true
}: {
  type?: ProjectType;
  actorRoles?: { role: string; customRoleId?: string }[];
  shouldUseNewPrivilegeSystem?: boolean;
} = {}) => {
  // Memberships a project template manages; a test adds one to see the refusal.
  const managedMembershipIds = new Set<string>();
  const projects = buildProjectManagement({
    templateManagedResources: {
      assertNotManaged: async ({ resourceIds }) => {
        if (resourceIds.some((id) => managedMembershipIds.has(id)))
          throw new RuleViolationError({ message: "Managed by the project template" });
      }
    }
  });
  const org = actorOrg({ shouldUseNewPrivilegeSystem });
  const project = projects.projectStore.add({ orgId: org.id, type });
  const scope = { scope: AccessScope.Project as const, orgId: org.id, projectId: project.id };
  const actorUserId = randomUUID();

  const addOrgUser = async (userId = randomUUID()) => {
    await projects.seed.membership({ scope: AccessScope.Organization, orgId: org.id, actor: { userId } });
    return userId;
  };
  const addProjectMember = (
    actor: { userId: string } | { identityId: string } | { groupId: string },
    roles: string[]
  ) => projects.seed.membership({ ...scope, actor, roles: roles.map((role) => ({ role })) });

  await addOrgUser(actorUserId);
  const addCustomRole = (rules: unknown[], slug = `custom-${randomUUID().slice(0, 8)}`) =>
    projects.seed.role({ owner: { projectId: project.id }, slug, permissions: packRules(rules as never) });
  const actor = () => actorContext({ principal: userPrincipal({ id: actorUserId }), org });
  const setActorRoles = (roles: { role: string; customRoleId?: string }[]) =>
    projects.seed.membership({ ...scope, actor: { userId: actorUserId }, roles });
  if (actorRoles.length) await setActorRoles(actorRoles);
  const permission = () =>
    projects.projectPermissionService.getProjectPermission({ actor: actor(), projectId: project.id });
  const rolesOf = async (ref: Actor) => {
    const membership = await projects.membershipService.getMember(scope, ref);
    return membership ? membership.roles.map((role) => role.customRoleSlug || role.role) : null;
  };
  const inTx = <T>(work: (tx: Parameters<typeof projects.projectMembershipService.within>[0]) => Promise<T>) =>
    projects.transactionRunner.run(({ tx }) => work(tx));

  return {
    ...projects,
    service: projects.projectMembershipService,
    managedMembershipIds,
    org,
    project,
    scope,
    actorUserId,
    actor,
    permission,
    addOrgUser,
    addProjectMember,
    addCustomRole,
    setActorRoles,
    rolesOf,
    inTx
  };
};

describe("ProjectMembershipService adding members", () => {
  test("should add an active org user with the roles asked for, and skip one already in the project", async () => {
    // Setup
    const t = await arrange();
    const userId = await t.addOrgUser();
    const roles = [permanent(ProjectMembershipRole.Member)];
    const authorize = async () =>
      t.service.authorizeAdd({
        actor: t.actor(),
        projectId: t.project.id,
        kind: ProjectMemberKind.User,
        roles,
        checkTargets: async () => [{ member: Actor.user(userId), fields: { userEmail: "ada@example.com" } }]
      });

    // Action
    const first = await authorize();
    const added = await t.inTx((tx) => t.service.within(tx).addMembers({ addition: first, ifAlreadyMember: "skip" }));
    const again = await t.inTx(async (tx) =>
      t.service.within(tx).addMembers({ addition: await authorize(), ifAlreadyMember: "skip" })
    );

    // Assert
    expect(added).toHaveLength(1);
    expect(again).toHaveLength(0);
    expect(await t.rolesOf(Actor.user(userId))).toEqual([ProjectMembershipRole.Member]);
  });

  test("should refuse a user who no longer holds active org access, and add no one", async () => {
    // Setup
    const t = await arrange();
    const outsider = randomUUID();
    const addition = await t.service.authorizeAdd({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      roles: [permanent(ProjectMembershipRole.Member)],
      checkTargets: async () => [{ member: Actor.user(outsider), fields: {} }]
    });

    // Action
    const result = t.inTx((tx) => t.service.within(tx).addMembers({ addition, ifAlreadyMember: "skip" }));

    // Assert
    await expect(result).rejects.toThrow("no longer an active member of this organization");
    expect(await t.rolesOf(Actor.user(outsider))).toBeNull();
  });

  test.each([ProjectType.PAM, ProjectType.AgentVault])(
    "should refuse any role but admin or member, and more than one role, in %s",
    async (type) => {
      // Setup
      const t = await arrange({ type });
      const authorize = async (roles: TRoleInput[]) =>
        t.service.authorizeAdd({
          actor: t.actor(),
          projectId: t.project.id,
          kind: ProjectMemberKind.Group,
          roles,
          checkTargets: async () => [{ member: Actor.group(randomUUID()), fields: {} }]
        });

      // Action
      const viewer = authorize([permanent(ProjectMembershipRole.Viewer)]);
      const custom = authorize([permanent("my-custom-role")]);
      const two = authorize([permanent(ProjectMembershipRole.Admin), permanent(ProjectMembershipRole.Member)]);

      // Assert
      await expect(viewer).rejects.toThrow("only supports Admin and Member roles.");
      await expect(custom).rejects.toThrow("only supports Admin and Member roles.");
      await expect(two).rejects.toThrow("memberships hold a single role.");
    }
  );

  test("should refuse a custom role without RBAC on the plan, and resolve it with RBAC", async () => {
    // Setup
    const t = await arrange();
    const custom = await t.addCustomRole([], "auditor");
    const authorize = async () =>
      t.service.authorizeAdd({
        actor: t.actor(),
        projectId: t.project.id,
        kind: ProjectMemberKind.Identity,
        roles: [permanent("auditor")],
        checkTargets: async () => [{ member: Actor.identity(randomUUID()), fields: {} }]
      });

    // Action
    const withoutRbac = await authorize().catch((error: Error) => error);
    t.licenseService.setPlan(t.org.id, enterprisePlan());
    const withRbac = await authorize();

    // Assert
    expect(withoutRbac).toMatchObject({
      message:
        "Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles."
    });
    expect(withRbac.customRoleIds.get("auditor")).toBe(custom.id);
  });

  test("should refuse temporary access on Secrets Manager without the plan, but not on other products", async () => {
    // Setup
    const secrets = await arrange();
    const kms = await arrange({ type: ProjectType.KMS });
    secrets.licenseService.setPlan(secrets.org.id, { secretsTemporaryAccess: false });
    kms.licenseService.setPlan(kms.org.id, { secretsTemporaryAccess: false });
    const temporary: TRoleInput[] = [
      permanent(ProjectMembershipRole.Member),
      {
        role: ProjectMembershipRole.Viewer,
        isTemporary: true,
        temporaryRange: "1h",
        temporaryAccessStartTime: new Date().toISOString()
      }
    ];

    // Action
    const onSecrets = secrets.service.assertRolesAllowed({
      projectId: secrets.project.id,
      kind: ProjectMemberKind.User,
      roles: temporary
    });
    const onKms = kms.service.assertRolesAllowed({
      projectId: kms.project.id,
      kind: ProjectMemberKind.User,
      roles: temporary
    });

    // Assert
    await expect(onSecrets).rejects.toThrow(
      "Temporary access is not available on your current plan. Please upgrade to continue."
    );
    await expect(onKms).resolves.toBeUndefined();
  });

  test("should refuse roles with no permanent one before anything else", async () => {
    // Setup
    const t = await arrange();

    // Action
    const result = t.service.assertRolesAllowed({
      projectId: t.project.id,
      kind: ProjectMemberKind.Group,
      roles: [{ role: ProjectMembershipRole.Member, isTemporary: true }]
    });

    // Assert
    await expect(result).rejects.toThrow("Group must have at least one permanent role");
  });

  test("should run the actor owner's check after the product's role rules and stop on its refusal", async () => {
    // Setup
    const t = await arrange({ type: ProjectType.PAM });
    let checked = false;

    // Action
    const productRefusal = t.service.authorizeAdd({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.Identity,
      roles: [permanent(ProjectMembershipRole.Viewer)],
      checkTargets: async () => {
        checked = true;
        return [];
      }
    });
    await expect(productRefusal).rejects.toThrow("only supports Admin and Member roles.");
    const ownerRefusal = t.service.authorizeAdd({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.Identity,
      roles: [permanent(ProjectMembershipRole.Member)],
      checkTargets: async () => {
        throw new RuleViolationError({ message: "Machine identity 'x' is not an active member of this organization" });
      }
    });

    // Assert
    expect(checked).toBe(false);
    await expect(ownerRefusal).rejects.toThrow("is not an active member of this organization");
  });
});

describe("ProjectMembershipService changing members", () => {
  const contractorEditorRules = [
    {
      action: [ProjectPermissionMemberActions.Read, ProjectPermissionMemberActions.Edit],
      subject: ProjectPermissionSub.Member
    },
    {
      action: [ProjectPermissionMemberActions.AssignRole, ProjectPermissionMemberActions.GrantPrivileges],
      subject: ProjectPermissionSub.Member,
      conditions: { userEmail: { $glob: "*@contractors.example" } }
    }
  ];

  const arrangeContractorEditor = async () => {
    const t = await arrange({ actorRoles: [] });
    const role = await t.addCustomRole(contractorEditorRules);
    await t.setActorRoles([{ role: ProjectMembershipRole.Custom, customRoleId: role.id }]);
    return t;
  };

  test("should refuse an email-scoped actor stripping an out-of-scope admin down to no-access", async () => {
    // Setup
    const t = await arrangeContractorEditor();
    const target = await t.addOrgUser();
    await t.addProjectMember({ userId: target }, [ProjectMembershipRole.Admin]);

    // Action
    const result = t.service.authorizeUpdate({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      member: Actor.user(target),
      roles: [permanent(ProjectMembershipRole.NoAccess)],
      checkTarget: async () => ({ userEmail: "alice@corp.example" })
    });

    // Assert
    await expect(result).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    expect(await t.rolesOf(Actor.user(target))).toEqual([ProjectMembershipRole.Admin]);
  });

  test("should let the same actor change a member inside its scope", async () => {
    // Setup
    const t = await arrangeContractorEditor();
    const target = await t.addOrgUser();
    await t.addProjectMember({ userId: target }, [ProjectMembershipRole.NoAccess]);

    // Action
    const change = await t.service.authorizeUpdate({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      member: Actor.user(target),
      roles: [permanent(ProjectMembershipRole.NoAccess)],
      checkTarget: async () => ({ userEmail: "bob@contractors.example" })
    });
    await t.inTx((tx) => t.service.within(tx).applyChange(change));

    // Assert
    expect(await t.rolesOf(Actor.user(target))).toEqual([ProjectMembershipRole.NoAccess]);
  });

  test.each([ProjectType.PAM, ProjectType.AgentVault])(
    "should refuse changing a member to any role but admin or member in %s",
    async (type) => {
      // Setup
      const t = await arrange({ type });
      const target = await t.addOrgUser();
      await t.addProjectMember({ userId: target }, [ProjectMembershipRole.Member]);
      const authorize = async (role: string) =>
        t.service.authorizeUpdate({
          actor: t.actor(),
          projectId: t.project.id,
          kind: ProjectMemberKind.User,
          member: Actor.user(target),
          roles: [permanent(role)],
          checkTarget: async () => ({})
        });

      // Action
      const viewer = authorize(ProjectMembershipRole.Viewer);
      const custom = authorize("my-custom-role");

      // Assert
      await expect(viewer).rejects.toThrow("only supports Admin and Member roles.");
      await expect(custom).rejects.toThrow("only supports Admin and Member roles.");
      expect(await t.rolesOf(Actor.user(target))).toEqual([ProjectMembershipRole.Member]);
    }
  );

  test("should refuse changing an actor that isn't a member, with the kind in the message", async () => {
    // Setup
    const t = await arrange();

    // Action
    const result = t.service.authorizeUpdate({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.Identity,
      member: Actor.identity(randomUUID()),
      roles: [permanent(ProjectMembershipRole.Member)],
      checkTarget: async () => ({})
    });

    // Assert
    await expect(result).rejects.toThrow("Identity doesn't have membership");
  });

  test("should scope an identity edit check to the identity", async () => {
    // Setup
    const t = await arrange({ actorRoles: [] });
    const allowed = randomUUID();
    const other = randomUUID();
    const role = await t.addCustomRole([
      {
        action: [
          ProjectPermissionIdentityActions.Edit,
          ProjectPermissionIdentityActions.AssignRole,
          ProjectPermissionIdentityActions.GrantPrivileges
        ],
        subject: ProjectPermissionSub.Identity,
        conditions: { identityId: { $eq: allowed } }
      }
    ]);
    await t.setActorRoles([{ role: ProjectMembershipRole.Custom, customRoleId: role.id }]);
    const update = async (identityId: string) =>
      t.service.authorizeUpdate({
        actor: t.actor(),
        projectId: t.project.id,
        kind: ProjectMemberKind.Identity,
        member: Actor.identity(identityId),
        roles: [permanent(ProjectMembershipRole.NoAccess)],
        checkTarget: async () => ({ identityId })
      });

    // Action
    const denied = update(other);
    const allowedResult = update(allowed);

    // Assert
    await expect(denied).rejects.toMatchObject({ name: "PermissionDenied" });
    await expect(allowedResult).rejects.toThrow("Identity doesn't have membership");
  });

  test.each([
    [ProjectType.PAM, "Privileged Access Manager must keep at least one admin"],
    [ProjectType.AgentVault, "This project must keep at least one admin"]
  ])("should refuse demoting the last admin of a %s project, and change nothing", async (type, message) => {
    // Setup
    const t = await arrange({ type });
    const identityId = randomUUID();
    await t.seed.membership({ scope: AccessScope.Organization, orgId: t.org.id, actor: { identityId } });
    await t.addProjectMember({ identityId }, [ProjectMembershipRole.Admin]);
    // The actor's permission as an admin, then its own row gone, so the identity is the project's only admin.
    const permissionWhileAdmin = await t.permission();
    vi.spyOn(t.projectPermissionService, "getProjectPermission").mockResolvedValue(permissionWhileAdmin);
    const actorMembership = await t.membershipService.getMember(t.scope, Actor.user(t.actorUserId));
    await t.seed.removeMembership(actorMembership!.id);

    // Action
    const change = await t.service.authorizeUpdate({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.Identity,
      member: Actor.identity(identityId),
      roles: [permanent(ProjectMembershipRole.Member)],
      checkTarget: async () => ({ identityId })
    });
    const result = t.inTx((tx) => t.service.within(tx).applyChange(change));

    // Assert
    await expect(result).rejects.toThrow(message);
    expect(await t.rolesOf(Actor.identity(identityId))).toEqual([ProjectMembershipRole.Admin]);
  });
});

describe("ProjectMembershipService removing members", () => {
  test("should remove a member and its privileges in the project", async () => {
    // Setup
    const t = await arrange();
    const target = await t.addOrgUser();
    await t.addProjectMember({ userId: target }, [ProjectMembershipRole.Member]);
    await t.seed.privilege({ actor: { userId: target }, projectId: t.project.id, permissions: packRules([]) });

    // Action
    const removal = await t.service.authorizeRemoval({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      member: Actor.user(target),
      checkTarget: async () => ({})
    });
    const removed = await t.inTx((tx) =>
      t.service.within(tx).removeMembers({
        scope: removal.scope,
        membershipIds: [removal.membershipId],
        retainAdmin: removal.retainAdmin
      })
    );

    // Assert
    expect(removed).toHaveLength(1);
    expect(await t.rolesOf(Actor.user(target))).toBeNull();
    expect([...t.grantStore.rows.privileges.values()].filter((row) => row.actorUserId === target)).toEqual([]);
  });

  test("should refuse removing yourself and a non-member", async () => {
    // Setup
    const t = await arrange();

    // Action
    const self = t.service.authorizeRemoval({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      member: Actor.user(t.actorUserId),
      checkTarget: async () => ({})
    });
    const stranger = t.service.authorizeRemoval({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.Group,
      member: Actor.group(randomUUID()),
      checkTarget: async () => ({})
    });

    // Assert
    await expect(self).rejects.toThrow("You can't delete your own membership");
    await expect(stranger).rejects.toThrow("Group doesn't have membership");
  });

  test("should refuse an actor removing a member who holds more than it does, on the legacy privilege system", async () => {
    // Setup
    const t = await arrange({ actorRoles: [], shouldUseNewPrivilegeSystem: false });
    const role = await t.addCustomRole([
      { action: ProjectPermissionMemberActions.Delete, subject: ProjectPermissionSub.Member }
    ]);
    await t.setActorRoles([{ role: ProjectMembershipRole.Custom, customRoleId: role.id }]);
    const target = await t.addOrgUser();
    await t.addProjectMember({ userId: target }, [ProjectMembershipRole.Admin]);

    // Action
    const result = t.service.authorizeRemoval({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      member: Actor.user(target),
      checkTarget: async () => ({ userEmail: "alice@corp.example" })
    });

    // Assert
    await expect(result).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    expect(await t.rolesOf(Actor.user(target))).toEqual([ProjectMembershipRole.Admin]);
  });
});

describe("ProjectMembershipService.authorizeRemovals", () => {
  test("should authorize several members at once and remove them in one write", async () => {
    // Setup
    const t = await arrange();
    const [first, second] = [await t.addOrgUser(), await t.addOrgUser()];
    await t.addProjectMember({ userId: first }, [ProjectMembershipRole.Member]);
    await t.addProjectMember({ userId: second }, [ProjectMembershipRole.Viewer]);

    // Action
    const removal = await t.service.authorizeRemovals({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      resolveTargets: async () => [first, second].map((userId) => ({ member: Actor.user(userId), fields: {} }))
    });
    const removed = await t.inTx((tx) => t.service.within(tx).removeMembers(removal));

    // Assert
    expect(removed).toHaveLength(2);
    expect(await t.rolesOf(Actor.user(first))).toBeNull();
    expect(await t.rolesOf(Actor.user(second))).toBeNull();
  });

  test("should refuse an actor who can't remove members before resolving who is removed", async () => {
    // Setup
    const t = await arrange({ actorRoles: [{ role: ProjectMembershipRole.Viewer }] });
    let resolved = false;

    // Action
    const result = t.service.authorizeRemovals({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      resolveTargets: async () => {
        resolved = true;
        return [];
      }
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(resolved).toBe(false);
  });

  test("should refuse the whole request when one member holds more than the actor, on the legacy privilege system", async () => {
    // Setup
    const t = await arrange({ actorRoles: [], shouldUseNewPrivilegeSystem: false });
    const role = await t.addCustomRole([
      { action: ProjectPermissionMemberActions.Delete, subject: ProjectPermissionSub.Member }
    ]);
    await t.setActorRoles([{ role: ProjectMembershipRole.Custom, customRoleId: role.id }]);
    const [weaker, stronger] = [await t.addOrgUser(), await t.addOrgUser()];
    await t.addProjectMember({ userId: weaker }, [ProjectMembershipRole.NoAccess]);
    await t.addProjectMember({ userId: stronger }, [ProjectMembershipRole.Admin]);

    // Action
    const result = t.service.authorizeRemovals({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      resolveTargets: async () => [weaker, stronger].map((userId) => ({ member: Actor.user(userId), fields: {} }))
    });

    // Assert
    await expect(result).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    expect(await t.rolesOf(Actor.user(weaker))).toEqual([ProjectMembershipRole.NoAccess]);
  });

  test("should refuse a target that isn't a member", async () => {
    // Setup
    const t = await arrange();

    // Action
    const result = t.service.authorizeRemovals({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      resolveTargets: async () => [{ member: Actor.user(randomUUID()), fields: {} }]
    });

    // Assert
    await expect(result).rejects.toThrow("User doesn't have membership");
  });
});

describe("ProjectMembershipService and memberships a project template manages", () => {
  const arrangeManagedMember = async () => {
    const t = await arrange();
    const target = await t.addOrgUser();
    await t.addProjectMember({ userId: target }, [ProjectMembershipRole.Member]);
    const membership = await t.membershipService.getMember(t.scope, Actor.user(target));
    t.managedMembershipIds.add(membership!.id);
    return { ...t, target };
  };

  test("should refuse to change the roles of a managed membership", async () => {
    // Setup
    const t = await arrangeManagedMember();

    // Action
    const result = t.service.authorizeUpdate({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      member: Actor.user(t.target),
      roles: [permanent(ProjectMembershipRole.Viewer)],
      checkTarget: async () => ({})
    });

    // Assert
    await expect(result).rejects.toThrow("Managed by the project template");
    expect(await t.rolesOf(Actor.user(t.target))).toEqual([ProjectMembershipRole.Member]);
  });

  test("should refuse to remove a managed membership, alone or with others", async () => {
    // Setup
    const t = await arrangeManagedMember();
    const other = await t.addOrgUser();
    await t.addProjectMember({ userId: other }, [ProjectMembershipRole.Viewer]);

    // Action
    const single = t.service.authorizeRemoval({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      member: Actor.user(t.target),
      checkTarget: async () => ({})
    });
    const bulk = t.service.authorizeRemovals({
      actor: t.actor(),
      projectId: t.project.id,
      kind: ProjectMemberKind.User,
      resolveTargets: async () => [t.target, other].map((userId) => ({ member: Actor.user(userId), fields: {} }))
    });

    // Assert
    await expect(single).rejects.toThrow("Managed by the project template");
    await expect(bulk).rejects.toThrow("Managed by the project template");
    expect(await t.rolesOf(Actor.user(other))).toEqual([ProjectMembershipRole.Viewer]);
  });
});
