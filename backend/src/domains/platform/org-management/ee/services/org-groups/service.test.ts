import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import {
  EntityNotFoundError,
  PERMISSION_BOUNDARY_ERROR_NAME,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { InMemoryGroupManagementService } from "@app/domains/platform/access-control/ce/testing/in-memory-group-management-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionGroupActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { OrgGroupService } from "./service";

const groupsRole = (actions: OrgPermissionGroupActions[]) =>
  packRules([{ action: actions, subject: OrgPermissionSubjects.Groups }]);

// The actor holds either a built-in role or a custom role with exactly these group actions.
const arrange = async ({
  actorRole = OrgMembershipRole.Admin,
  groupActions,
  newPrivilegeSystem = true,
  groups = true
}: {
  actorRole?: string;
  groupActions?: OrgPermissionGroupActions[];
  newPrivilegeSystem?: boolean;
  groups?: boolean;
} = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const { organizationStore, orgPermissionService } = buildOrganizations({ ...accessControl, licenseService });
  const root = actorOrg({ shouldUseNewPrivilegeSystem: newPrivilegeSystem });
  const subOrg = actorOrg({
    rootOrgId: root.id,
    parentOrgId: root.id,
    shouldUseNewPrivilegeSystem: newPrivilegeSystem
  });
  organizationStore.add(root);
  organizationStore.add(subOrg);
  licenseService.setPlan(root.id, { groups });
  licenseService.setPlan(subOrg.id, { groups });
  const groupManagementService = new InMemoryGroupManagementService(accessControl.grantStore);
  groupManagementService.rootOrgIds.set(subOrg.id, root.id);
  const service = new OrgGroupService(orgPermissionService, licenseService, groupManagementService);
  const userId = randomUUID();
  const actorRoles = async (orgId: string) => {
    if (!groupActions) return [{ role: actorRole }];
    const custom = await accessControl.seed.role({
      owner: { orgId },
      slug: `groups-${randomUUID()}`,
      permissions: groupsRole(groupActions)
    });
    return [{ role: "custom", customRoleId: custom.id }];
  };
  for (const org of [root, subOrg]) {
    // eslint-disable-next-line no-await-in-loop
    const roles = await actorRoles(org.id);
    // eslint-disable-next-line no-await-in-loop
    await accessControl.seed.membership({ scope: AccessScope.Organization, orgId: org.id, actor: { userId }, roles });
  }
  const principal = userPrincipal({ id: userId });
  const inRoot = () => actorContext({ principal, org: root });
  const inSubOrg = () => actorContext({ principal, org: subOrg });
  // A group of the root org holding the role there.
  const existingGroup = (role: string, name = "the-group") =>
    groupManagementService.createGroup({
      orgId: root.id,
      name,
      slug: `${name}-slug`,
      role: { slug: role, customRoleId: null }
    });
  return {
    ...accessControl,
    service,
    root,
    subOrg,
    inRoot,
    inSubOrg,
    existingGroup,
    licenseService,
    groupManagementService
  };
};

describe("OrgGroupService.createGroup", () => {
  test("should create the group with an org membership in its role and a slug derived from its name", async () => {
    // Setup
    const { service, inRoot, root } = await arrange();

    // Action
    const group = await service.createGroup({ actor: inRoot(), name: "Platform Team", role: OrgMembershipRole.Member });

    // Assert
    expect(group).toMatchObject({ orgId: root.id, name: "Platform Team" });
    expect(group.slug).toMatch(/^platform-team-[a-z0-9-]+$/);
    const fetched = await service.getGroup({ actor: inRoot(), groupId: group.id });
    expect(fetched.role).toBe(OrgMembershipRole.Member);
  });

  test("should refuse a name another group of the org uses and leave no membership behind", async () => {
    // Setup
    const { service, inRoot, root, existingGroup, grantStore } = await arrange();
    await existingGroup(OrgMembershipRole.Member, "taken");
    const membershipsBefore = grantStore.rows.memberships.size;

    // Action
    const result = service.createGroup({ actor: inRoot(), name: "taken", role: OrgMembershipRole.Member });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "This name or slug is already in use by another group in your organization. Please choose a different one."
      })
    );
    expect(grantStore.rows.memberships.size).toBe(membershipsBefore);
    expect(
      (await service.listGroups({ actor: inRoot() })).filter(({ group }) => group.isOwnedBy(root.id))
    ).toHaveLength(1);
  });

  test("should refuse without groups on the plan", async () => {
    // Setup
    const { service, inRoot } = await arrange({ groups: false });

    // Action
    const result = service.createGroup({ actor: inRoot(), name: "Team", role: OrgMembershipRole.Member });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to create group due to plan restriction. Upgrade plan to create group."
      })
    );
  });

  test("should refuse an actor who can't create groups", async () => {
    // Setup
    const { service, inRoot } = await arrange({ actorRole: OrgMembershipRole.NoAccess });

    // Action
    const result = service.createGroup({ actor: inRoot(), name: "Team", role: OrgMembershipRole.NoAccess });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should refuse giving a new group a role beyond the actor's own on the legacy privilege system", async () => {
    // Setup
    const { service, inRoot } = await arrange({
      groupActions: [OrgPermissionGroupActions.Create, OrgPermissionGroupActions.GrantPrivileges],
      newPrivilegeSystem: false
    });

    // Action
    const result = service.createGroup({ actor: inRoot(), name: "Admins", role: OrgMembershipRole.Admin });

    // Assert
    await expect(result).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
  });
});

describe("OrgGroupService.createGroup group cap", () => {
  const capOf = async (max: number) => {
    const arranged = await arrange();
    arranged.licenseService.setPlan(arranged.root.id, { groups: true, platformGroupsPerOrgLimit: max });
    return arranged;
  };

  test("should refuse a group past the cap, counting the root org and its sub-orgs together", async () => {
    // Setup
    const { service, inSubOrg, existingGroup, groupManagementService, subOrg } = await capOf(2);
    await existingGroup(OrgMembershipRole.Member, "root-group");
    await groupManagementService.createGroup({
      orgId: subOrg.id,
      name: "sub-group",
      role: { slug: OrgMembershipRole.Member, customRoleId: null }
    });

    // Action
    const result = service.createGroup({ actor: inSubOrg(), name: "Another", role: OrgMembershipRole.Member });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "ResourceLimitExceeded",
      message:
        "Your organization and its sub-organizations already have the maximum of 2 groups. Delete groups you no longer use before creating another.",
      details: { max: 2, used: 2 }
    });
  });

  test("should allow a group up to the cap", async () => {
    // Setup
    const { service, inRoot, existingGroup } = await capOf(2);
    await existingGroup(OrgMembershipRole.Member, "root-group");

    // Action
    const group = await service.createGroup({ actor: inRoot(), name: "Second", role: OrgMembershipRole.Member });

    // Assert
    expect(group.name).toBe("Second");
  });

  test("should pass no cap to count against when the plan has none", async () => {
    // Setup
    const { service, inRoot, groupManagementService } = await arrange();
    const create = vi.spyOn(groupManagementService, "createGroup");

    // Action
    await service.createGroup({ actor: inRoot(), name: "Team", role: OrgMembershipRole.Member });

    // Assert
    expect(create.mock.calls[0][0].countCap).toBeUndefined();
  });
});

describe("OrgGroupService.updateGroup", () => {
  const editor = [
    OrgPermissionGroupActions.Read,
    OrgPermissionGroupActions.Edit,
    OrgPermissionGroupActions.GrantPrivileges
  ];
  const renamer = [
    OrgPermissionGroupActions.Read,
    OrgPermissionGroupActions.Edit,
    OrgPermissionGroupActions.AddMembers
  ];

  test("should refuse a weaker actor stripping an Admin group to no-access on the legacy privilege system", async () => {
    // Setup
    const { service, inRoot, existingGroup } = await arrange({ groupActions: editor, newPrivilegeSystem: false });
    const group = await existingGroup(OrgMembershipRole.Admin);

    // Action
    const result = service.updateGroup({ actor: inRoot(), groupId: group.id, role: OrgMembershipRole.NoAccess });

    // Assert
    await expect(result).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    expect((await service.getGroup({ actor: inRoot(), groupId: group.id })).role).toBe(OrgMembershipRole.Admin);
  });

  test("should bound a downgrade on the legacy privilege system by the role the group holds, not the one asked for", async () => {
    // Setup
    const { service, inRoot, existingGroup } = await arrange({ groupActions: editor, newPrivilegeSystem: false });
    const admins = await existingGroup(OrgMembershipRole.Admin, "admins");
    const nobodies = await existingGroup(OrgMembershipRole.NoAccess, "nobodies");

    // Action
    const downgrade = service.updateGroup({ actor: inRoot(), groupId: admins.id, role: OrgMembershipRole.Member });
    const rename = service.updateGroup({ actor: inRoot(), groupId: admins.id, name: "Renamed" });
    const ordinary = await service.updateGroup({
      actor: inRoot(),
      groupId: nobodies.id,
      role: OrgMembershipRole.NoAccess
    });

    // Assert
    await expect(downgrade).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    await expect(rename).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    expect(ordinary.id).toBe(nobodies.id);
  });

  test.each([true, false])("should let an admin change an Admin group's role (new system: %s)", async (newSystem) => {
    // Setup
    const { service, inRoot, existingGroup } = await arrange({ newPrivilegeSystem: newSystem });
    const group = await existingGroup(OrgMembershipRole.Admin);

    // Action
    await service.updateGroup({ actor: inRoot(), groupId: group.id, role: OrgMembershipRole.Member });

    // Assert
    expect((await service.getGroup({ actor: inRoot(), groupId: group.id })).role).toBe(OrgMembershipRole.Member);
  });

  test("should bound a rename like adding a member on the new system", async () => {
    // Setup
    const withoutAddMembers = await arrange({ groupActions: editor });
    const withAddMembers = await arrange({ groupActions: renamer });
    const refused = await withoutAddMembers.existingGroup(OrgMembershipRole.NoAccess);
    const allowed = await withAddMembers.existingGroup(OrgMembershipRole.NoAccess);

    // Action
    const refusal = withoutAddMembers.service.updateGroup({
      actor: withoutAddMembers.inRoot(),
      groupId: refused.id,
      name: "Admins"
    });
    const renamed = await withAddMembers.service.updateGroup({
      actor: withAddMembers.inRoot(),
      groupId: allowed.id,
      name: "Admins"
    });

    // Assert
    await expect(refusal).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    expect(renamed.name).toBe("Admins");
  });

  test("should treat neither a resent current name nor a slug-only change as a rename", async () => {
    // Setup
    const { service, inRoot, existingGroup } = await arrange({ groupActions: editor });
    const group = await existingGroup(OrgMembershipRole.NoAccess);

    // Action
    const resent = await service.updateGroup({
      actor: inRoot(),
      groupId: group.id,
      name: "the-group",
      role: OrgMembershipRole.NoAccess
    });
    const reslugged = await service.updateGroup({ actor: inRoot(), groupId: group.id, slug: "New Slug" });

    // Assert
    expect(resent.name).toBe("the-group");
    expect(reslugged.slug).toBe("new-slug");
  });

  test("should let a sub-org change only the role of a root group linked into it", async () => {
    // Setup
    const { service, inSubOrg, subOrg, existingGroup, seed } = await arrange();
    const group = await existingGroup(OrgMembershipRole.Member);
    await seed.membership({
      scope: AccessScope.Organization,
      orgId: subOrg.id,
      actor: { groupId: group.id },
      roles: [{ role: OrgMembershipRole.Member }]
    });

    // Action
    const rename = service.updateGroup({ actor: inSubOrg(), groupId: group.id, name: "Renamed" });
    await service.updateGroup({ actor: inSubOrg(), groupId: group.id, role: OrgMembershipRole.NoAccess });

    // Assert
    await expect(rename).rejects.toThrow(
      new RuleViolationError({
        message: "Cannot update name or slug of a linked group. Only the role in this sub-organization can be updated."
      })
    );
    const inSub = await service.getGroup({ actor: inSubOrg(), groupId: group.id });
    expect(inSub).toMatchObject({ name: "the-group", role: OrgMembershipRole.NoAccess });
  });

  test("should answer a group with no membership in the org as not found", async () => {
    // Setup
    const { service, inSubOrg, existingGroup } = await arrange();
    const group = await existingGroup(OrgMembershipRole.Member);

    // Action
    const update = service.updateGroup({ actor: inSubOrg(), groupId: group.id, role: OrgMembershipRole.Member });
    const get = service.getGroup({ actor: inSubOrg(), groupId: group.id });

    // Assert
    await expect(update).rejects.toThrow(
      new EntityNotFoundError({ message: `Failed to find group with ID ${group.id}` })
    );
    await expect(get).rejects.toThrow(new EntityNotFoundError({ message: `Cannot find group with ID ${group.id}` }));
  });
});

describe("OrgGroupService reads", () => {
  test("should return a group with its custom role's slug and name, and list one entry per role", async () => {
    // Setup
    const { service, inRoot, root, seed } = await arrange();
    const custom = await seed.role({ owner: { orgId: root.id }, slug: "biller", permissions: [] });
    const group = await service.createGroup({ actor: inRoot(), name: "Billing", slug: "billing", role: "biller" });

    // Action
    const fetched = await service.getGroup({ actor: inRoot(), groupId: group.id });
    const listed = await service.listGroups({ actor: inRoot() });

    // Assert
    expect(fetched).toMatchObject({ role: "custom", customRoleSlug: "biller", customRole: { slug: "biller" } });
    expect(listed.map(({ group: { id }, role, roleId }) => ({ id, role, roleId }))).toEqual([
      { id: group.id, role: "custom", roleId: custom.id }
    ]);
  });
});
