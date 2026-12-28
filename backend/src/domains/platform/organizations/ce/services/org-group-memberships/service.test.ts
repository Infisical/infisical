import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { enterprisePlan } from "@app/domains/platform/license/ce/testing/test-features";

import { OrgPermissionGroupActions, OrgPermissionSubjects } from "../../models/permissions/org-permission-set";
import { actorContext, actorOrg, userPrincipal } from "../../testing/actor-context-fixture";
import { buildOrganizations } from "../../testing/build-organizations";

const member = (role: string) => ({ role, isTemporary: false });

// Root org, sub-org, a user who is admin in both, and a root org group.
const arrange = async () => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const { organizationStore, orgGroupMembershipService } = buildOrganizations({ ...accessControl, licenseService });
  const root = actorOrg();
  const subOrg = actorOrg({ rootOrgId: root.id, parentOrgId: root.id });
  organizationStore.add(root);
  organizationStore.add(subOrg);
  const userId = randomUUID();
  const { seed } = accessControl;
  const grant = (orgId: string, role: string, customRoleId?: string) =>
    seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId }, roles: [{ role, customRoleId }] });
  const group = await seed.group({ orgId: root.id, name: "platform" });
  const principal = userPrincipal({ id: userId });
  const inSubOrg = () => actorContext({ principal, org: subOrg });
  const inRoot = () => actorContext({ principal, org: root });
  const membershipOf = (orgId: string, groupId: string) =>
    accessControl.membershipService.getMember({ scope: AccessScope.Organization, orgId }, Actor.group(groupId));
  return {
    ...accessControl,
    service: orgGroupMembershipService!,
    licenseService,
    root,
    subOrg,
    group,
    grant,
    inSubOrg,
    inRoot,
    membershipOf
  };
};

const arrangeAdmin = async () => {
  const arranged = await arrange();
  await arranged.grant(arranged.root.id, OrgMembershipRole.Admin);
  await arranged.grant(arranged.subOrg.id, OrgMembershipRole.Admin);
  return arranged;
};

describe("OrgGroupMembershipService.addGroup", () => {
  test("should link the root org's group into the sub-org with the requested roles", async () => {
    // Setup
    const { service, inSubOrg, group, subOrg, membershipOf } = await arrangeAdmin();

    // Action
    const result = await service.addGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("member")] });

    // Assert
    expect(result.group).toEqual({ id: group.id, name: "platform" });
    const membership = await membershipOf(subOrg.id, group.id);
    expect(membership?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Member]);
  });

  test("should refuse to link a group in a root org", async () => {
    // Setup
    const { service, inRoot, group, root, membershipOf } = await arrangeAdmin();

    // Action
    const result = service.addGroup({ actor: inRoot(), groupId: group.id, roles: [member("member")] });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Organization membership cannot be created for groups in root organization" })
    );
    expect(await membershipOf(root.id, group.id)).toBeNull();
  });

  test("should refuse to link a group the sub-org owns", async () => {
    // Setup
    const { service, inSubOrg, seed, subOrg, membershipOf } = await arrangeAdmin();
    const ownGroup = await seed.group({ orgId: subOrg.id, name: "local" });

    // Action
    const result = service.addGroup({ actor: inSubOrg(), groupId: ownGroup.id, roles: [member("member")] });

    // Assert
    await expect(result).rejects.toThrow(
      "Group 'local' belongs to this organization. Only groups from the parent organization can be linked to it."
    );
    expect(await membershipOf(subOrg.id, ownGroup.id)).toBeNull();
  });

  test("should answer a group of another tenant as not found", async () => {
    // Setup
    const { service, inSubOrg, seed } = await arrangeAdmin();
    const foreign = await seed.group({ orgId: randomUUID() });

    // Action
    const result = service.addGroup({ actor: inSubOrg(), groupId: foreign.id, roles: [member("member")] });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Group with ID '${foreign.id}' not found` })
    );
  });

  test("should refuse when the actor can't link groups in the root org", async () => {
    // Setup
    const { service, inSubOrg, group, grant, root, subOrg, membershipOf } = await arrange();
    await grant(root.id, OrgMembershipRole.Member);
    await grant(subOrg.id, OrgMembershipRole.Admin);

    // Action
    const result = service.addGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("member")] });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await membershipOf(subOrg.id, group.id)).toBeNull();
  });

  test("should refuse a group that is already a member and keep its roles", async () => {
    // Setup
    const { service, inSubOrg, group, subOrg, membershipOf } = await arrangeAdmin();
    await service.addGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("member")] });

    // Action
    const result = service.addGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("admin")] });

    // Assert
    await expect(result).rejects.toThrow("Group is already a member");
    const membership = await membershipOf(subOrg.id, group.id);
    expect(membership?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Member]);
  });

  test("should refuse a custom role when the plan has no RBAC", async () => {
    // Setup
    const { service, inSubOrg, group, seed, subOrg, membershipOf } = await arrangeAdmin();
    await seed.role({ owner: { orgId: subOrg.id }, slug: "auditor" });

    // Action
    const result = service.addGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("auditor")] });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to assign custom role to group due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles."
    );
    expect(await membershipOf(subOrg.id, group.id)).toBeNull();
  });

  test("should assign a custom role when the plan has RBAC", async () => {
    // Setup
    const { service, inSubOrg, group, seed, subOrg, licenseService, membershipOf } = await arrangeAdmin();
    licenseService.setPlan(subOrg.id, enterprisePlan());
    const auditor = await seed.role({ owner: { orgId: subOrg.id }, slug: "auditor" });

    // Action
    await service.addGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("auditor")] });

    // Assert
    const membership = await membershipOf(subOrg.id, group.id);
    expect(membership?.roles.map((role) => role.customRoleId)).toEqual([auditor.id]);
  });

  test("should refuse a group with no permanent role", async () => {
    // Setup
    const { service, inSubOrg, group } = await arrangeAdmin();

    // Action
    const result = service.addGroup({
      actor: inSubOrg(),
      groupId: group.id,
      roles: [{ role: "member", isTemporary: true, temporaryRange: "1h", temporaryAccessStartTime: new Date() }]
    });

    // Assert
    await expect(result).rejects.toThrow("Group must have at least one permanent role");
  });

  test("should refuse a role that grants more than the actor holds", async () => {
    // Setup
    const { service, inSubOrg, group, grant, seed, root, subOrg, licenseService, membershipOf } = await arrange();
    licenseService.setPlan(subOrg.id, enterprisePlan());
    await grant(root.id, OrgMembershipRole.Admin);
    const groupManager = await seed.role({
      owner: { orgId: subOrg.id },
      slug: "group-manager",
      permissions: packRules([
        {
          action: [OrgPermissionGroupActions.Create, OrgPermissionGroupActions.Read],
          subject: OrgPermissionSubjects.Groups
        }
      ])
    });
    await grant(subOrg.id, OrgMembershipRole.Custom, groupManager.id);

    // Action
    const result = service.addGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("admin")] });

    // Assert
    await expect(result).rejects.toThrow("Failed to link group to sub-organization");
    expect(await membershipOf(subOrg.id, group.id)).toBeNull();
  });
});

describe("OrgGroupMembershipService.updateGroup", () => {
  test("should replace the linked group's roles", async () => {
    // Setup
    const { service, inSubOrg, group, subOrg, membershipOf } = await arrangeAdmin();
    await service.addGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("member")] });

    // Action
    await service.updateGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("no-access")] });

    // Assert
    const membership = await membershipOf(subOrg.id, group.id);
    expect(membership?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.NoAccess]);
  });

  test("should refuse a group that isn't linked", async () => {
    // Setup
    const { service, inSubOrg, group } = await arrangeAdmin();

    // Action
    const result = service.updateGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("member")] });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Group doesn't have membership" }));
  });

  test("should refuse only temporary roles before checking whether the group is linked", async () => {
    // Setup
    const { service, inSubOrg, group } = await arrangeAdmin();
    const temporary = {
      ...member("member"),
      isTemporary: true,
      temporaryRange: "1h",
      temporaryAccessStartTime: new Date().toISOString()
    };

    // Action
    const result = service.updateGroup({ actor: inSubOrg(), groupId: group.id, roles: [temporary] });

    // Assert
    await expect(result).rejects.toThrow("Group must have at least one permanent role");
  });

  test("should refuse to change a group that holds more than the actor", async () => {
    // Setup
    const { service, inSubOrg, group, grant, seed, root, subOrg, licenseService, membershipOf } = await arrange();
    licenseService.setPlan(subOrg.id, enterprisePlan());
    await grant(root.id, OrgMembershipRole.Admin);
    await seed.membership({
      scope: AccessScope.Organization,
      orgId: subOrg.id,
      actor: { groupId: group.id },
      roles: [{ role: OrgMembershipRole.Admin }]
    });
    const groupEditor = await seed.role({
      owner: { orgId: subOrg.id },
      slug: "group-editor",
      permissions: packRules([
        {
          action: [OrgPermissionGroupActions.Edit, OrgPermissionGroupActions.Read],
          subject: OrgPermissionSubjects.Groups
        }
      ])
    });
    await grant(subOrg.id, OrgMembershipRole.Custom, groupEditor.id);

    // Action
    const result = service.updateGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("no-access")] });

    // Assert
    await expect(result).rejects.toThrow("Failed to change the roles of a more privileged group");
    const membership = await membershipOf(subOrg.id, group.id);
    expect(membership?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Admin]);
  });
});

describe("OrgGroupMembershipService.getGroup", () => {
  test("should return the linked group's membership with its name and roles", async () => {
    // Setup
    const { service, inSubOrg, group } = await arrangeAdmin();
    await service.addGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("member")] });

    // Action
    const membership = await service.getGroup({ actor: inSubOrg(), groupId: group.id });

    // Assert
    expect(membership.group.name).toBe("platform");
    expect(membership.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Member]);
  });

  test("should answer a group that isn't linked as not found", async () => {
    // Setup
    const { service, inSubOrg, group } = await arrangeAdmin();

    // Action
    const result = service.getGroup({ actor: inSubOrg(), groupId: group.id });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Group membership not found" }));
  });

  test("should refuse an actor who isn't a member of the org", async () => {
    // Setup
    const { service, inSubOrg, group } = await arrange();

    // Action
    const result = service.getGroup({ actor: inSubOrg(), groupId: group.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("OrgGroupMembershipService.listGroups", () => {
  test("should list only the org's group memberships with the total count", async () => {
    // Setup
    const { service, inSubOrg, group, seed, root } = await arrangeAdmin();
    await service.addGroup({ actor: inSubOrg(), groupId: group.id, roles: [member("member")] });
    const unlinked = await seed.group({ orgId: root.id });
    await seed.membership({ scope: AccessScope.Organization, orgId: root.id, actor: { groupId: unlinked.id } });

    // Action
    const listed = await service.listGroups({ actor: inSubOrg(), filter: {} });

    // Assert
    expect(listed.totalCount).toBe(1);
    expect(listed.memberships.map((membership) => membership.groupId)).toEqual([group.id]);
  });
});

describe("OrgGroupMembershipService.authorizeGroupUnlink", () => {
  const linked = async (role: string = OrgMembershipRole.Member) => {
    const arranged = await arrange();
    await arranged.seed.membership({
      scope: AccessScope.Organization,
      orgId: arranged.subOrg.id,
      actor: { groupId: arranged.group.id },
      roles: [{ role }]
    });
    return arranged;
  };

  test("should authorize unlinking a root org's group and remove its link in the caller's transaction", async () => {
    // Setup
    const { service, inSubOrg, group, grant, root, subOrg, membershipOf, transactionRunner } = await linked();
    await grant(root.id, OrgMembershipRole.Admin);
    await grant(subOrg.id, OrgMembershipRole.Admin);

    // Action
    const result = await service.authorizeGroupUnlink({ actor: inSubOrg(), groupId: group.id });
    await transactionRunner.run(({ tx }) =>
      service.within(tx).unlinkGroup({ orgId: subOrg.id, groupId: group.id, projectIds: [] })
    );

    // Assert
    expect(result.group).toEqual({ id: group.id, name: "platform" });
    expect(await membershipOf(subOrg.id, group.id)).toBeNull();
  });

  test("should refuse a group the org owns, telling the caller to delete it instead", async () => {
    // Setup
    const { service, inSubOrg, grant, seed, root, subOrg } = await linked();
    await grant(root.id, OrgMembershipRole.Admin);
    await grant(subOrg.id, OrgMembershipRole.Admin);
    const ownGroup = await seed.group({ orgId: subOrg.id, name: "local" });

    // Action
    const result = service.authorizeGroupUnlink({ actor: inSubOrg(), groupId: ownGroup.id });

    // Assert
    await expect(result).rejects.toThrow(
      "Group 'local' belongs to this organization and can't be unlinked from it. Delete the group instead."
    );
  });

  test("should refuse when the actor can't link groups in the root org", async () => {
    // Setup
    const { service, inSubOrg, group, grant, root, subOrg, membershipOf } = await linked();
    await grant(root.id, OrgMembershipRole.Member);
    await grant(subOrg.id, OrgMembershipRole.Admin);

    // Action
    const result = service.authorizeGroupUnlink({ actor: inSubOrg(), groupId: group.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await membershipOf(subOrg.id, group.id)).not.toBeNull();
  });

  test("should refuse a group that isn't linked", async () => {
    // Setup
    const { service, inSubOrg, group } = await arrangeAdmin();

    // Action
    const result = service.authorizeGroupUnlink({ actor: inSubOrg(), groupId: group.id });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Group doesn't have membership" }));
  });

  test("should answer a group of another tenant as not found", async () => {
    // Setup
    const { service, inSubOrg, seed } = await arrangeAdmin();
    const foreign = await seed.group({ orgId: randomUUID() });

    // Action
    const result = service.authorizeGroupUnlink({ actor: inSubOrg(), groupId: foreign.id });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Group with ID '${foreign.id}' not found` })
    );
  });
});
