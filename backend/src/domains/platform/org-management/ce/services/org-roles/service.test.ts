import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { OrgRoleService } from "./service";

const readMembers = [{ subject: OrgPermissionSubjects.Member, action: ["read"] }];

const arrange = async ({
  role = OrgMembershipRole.Admin,
  rbac = true,
  inSubOrg = false
}: { role?: string; rbac?: boolean; inSubOrg?: boolean } = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const { organizationStore, orgPermissionService } = buildOrganizations({ ...accessControl, licenseService });
  const root = actorOrg();
  const subOrg = actorOrg({ rootOrgId: root.id, parentOrgId: root.id });
  organizationStore.add(root);
  organizationStore.add(subOrg);
  const org = inSubOrg ? subOrg : root;
  licenseService.setPlan(org.id, { rbac });
  const userId = randomUUID();
  await accessControl.seed.membership({
    scope: AccessScope.Organization,
    orgId: org.id,
    actor: { userId },
    roles: [{ role }]
  });
  const mappedRoleIds = new Set<string>();
  const mappings = { isRoleMapped: async ({ roleId }: { roleId: string }) => mappedRoleIds.has(roleId) };
  const service = new OrgRoleService(orgPermissionService, licenseService, accessControl.roleService, mappings);
  const actor = () => actorContext({ principal: userPrincipal({ id: userId }), org });
  accessControl.roleStore.rootOrgIds.set(subOrg.id, root.id);
  return { ...accessControl, service, licenseService, org, root, subOrg, actor, mappedRoleIds, userId };
};

describe("OrgRoleService", () => {
  test("should create a custom role the org can then list after its built-in roles", async () => {
    // Setup
    const { service, actor, org } = await arrange();

    // Action
    const created = await service.createRole({ actor: actor(), slug: "biller", name: "Biller", rules: readMembers });
    const listed = await service.listRoles({ actor: actor() });

    // Assert
    expect(created).toMatchObject({ slug: "biller", name: "Biller", orgId: org.id });
    expect(created.permissions).toEqual([expect.objectContaining(readMembers[0])]);
    expect(listed.map((role) => role.slug)).toEqual(["admin", "member", "no-access", "biller"]);
  });

  test("should refuse a sub-org role granting a root-only subject before checking the actor", async () => {
    // Setup
    const { service, actor, roleService, org } = await arrange({ role: OrgMembershipRole.NoAccess, inSubOrg: true });

    // Action
    const result = service.createRole({
      actor: actor(),
      slug: "sso-admin",
      name: "SSO admin",
      rules: [
        { subject: OrgPermissionSubjects.Sso, action: ["edit"] },
        { subject: OrgPermissionSubjects.Billing, action: ["read"] },
        { subject: OrgPermissionSubjects.Sso, action: ["read"] }
      ]
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Suborganization contains invalid permission subjects: sso,billing" })
    );
    expect(await roleService.listRoles({ orgId: org.id })).toEqual([]);
  });

  test("should refuse an actor whose role can't manage roles", async () => {
    // Setup
    const { service, actor } = await arrange({ role: OrgMembershipRole.NoAccess });

    // Action
    const create = service.createRole({ actor: actor(), slug: "biller", name: "Biller", rules: [] });
    const list = service.listRoles({ actor: actor() });

    // Assert
    await expect(create).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(list).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should refuse creating and updating custom roles without RBAC on the plan", async () => {
    // Setup
    const { service, actor, roleService, org, licenseService } = await arrange();
    const role = await service.createRole({ actor: actor(), slug: "biller", name: "Biller", rules: [] });
    licenseService.setPlan(org.id, { rbac: false });

    // Action
    const create = service.createRole({ actor: actor(), slug: "auditor", name: "Auditor", rules: [] });
    const update = service.updateRole({ actor: actor(), roleId: role.id, changes: { name: "Billing" } });

    // Assert
    await expect(create).rejects.toThrow(
      new RuleViolationError({
        message:
          "Failed to create custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to create custom roles."
      })
    );
    await expect(update).rejects.toThrow(
      new RuleViolationError({
        message:
          "Failed to update custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to update custom roles."
      })
    );
    expect((await roleService.listRoles({ orgId: org.id })).map((r) => r.name)).toEqual(["Biller"]);
  });

  test("should refuse deleting a role an external group mapping uses, and keep it", async () => {
    // Setup
    const { service, actor, roleService, org, mappedRoleIds } = await arrange();
    const role = await service.createRole({ actor: actor(), slug: "biller", name: "Biller", rules: [] });
    mappedRoleIds.add(role.id);

    // Action
    const result = service.deleteRole({ actor: actor(), roleId: role.id });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Cannot delete role assigned to external group organization role mapping. Please re-assign external mapping and try again."
      })
    );
    expect(await roleService.findRoleById({ orgId: org.id }, role.id)).not.toBeNull();
  });

  test("should find built-in roles by their fixed ids and slugs, and custom roles by theirs", async () => {
    // Setup
    const { service, actor } = await arrange();
    const custom = await service.createRole({ actor: actor(), slug: "biller", name: "Biller", rules: [] });

    // Action
    const admin = await service.getRoleById({ actor: actor(), roleId: "b11b49a9-09a9-4443-916a-4246f9ff2c69" });
    const noAccess = await service.getRoleBySlug({ actor: actor(), slug: "no-access" });
    const byId = await service.getRoleById({ actor: actor(), roleId: custom.id });
    const bySlug = await service.getRoleBySlug({ actor: actor(), slug: "biller" });

    // Assert
    expect(admin.slug).toBe("admin");
    expect(noAccess.name).toBe("No Access");
    expect(byId.slug).toBe("biller");
    expect(bySlug.id).toBe(custom.id);
  });

  test("should answer a role the org doesn't have as not found", async () => {
    // Setup
    const { service, actor } = await arrange();
    const missingId = randomUUID();

    // Action
    const byId = service.getRoleById({ actor: actor(), roleId: missingId });
    const bySlug = service.getRoleBySlug({ actor: actor(), slug: "ghost" });

    // Assert
    await expect(byId).rejects.toThrow(new EntityNotFoundError({ message: `Role with id ${missingId} not found` }));
    await expect(bySlug).rejects.toThrow(new EntityNotFoundError({ message: "Role with slug ghost not found" }));
  });

  test("should return the actor's packed permission with the memberships it comes from", async () => {
    // Setup
    const { service, actor, userId } = await arrange({ role: OrgMembershipRole.Member });

    // Action
    const { permissions, memberships } = await service.getPermissions({ actor: actor() });

    // Assert
    expect(permissions.length).toBeGreaterThan(0);
    expect(memberships).toEqual([
      expect.objectContaining({ actorUserId: userId, actorGroupId: null, roles: [{ role: OrgMembershipRole.Member }] })
    ]);
  });
});

describe("OrgRoleService.createRole org role cap", () => {
  test("should refuse a role past the cap, counting the root org and its sub-orgs together", async () => {
    // Setup
    const { service, actor, licenseService, root, subOrg, seed } = await arrange({ inSubOrg: true });
    licenseService.setPlan(root.id, { rbac: true, platformOrgRolesPerOrgLimit: 2 });
    await seed.role({ owner: { orgId: root.id }, slug: "root-role", permissions: [] });
    await seed.role({ owner: { orgId: subOrg.id }, slug: "sub-role", permissions: [] });

    // Action
    const result = service.createRole({ actor: actor(), slug: "biller", name: "Biller", rules: readMembers });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "ResourceLimitExceeded",
      message:
        "Your organization and its sub-organizations already have the maximum of 2 custom organization roles. Delete roles you no longer use before creating another.",
      details: { max: 2, used: 2 }
    });
  });

  test("should allow a role up to the cap", async () => {
    // Setup
    const { service, actor, licenseService, root, seed } = await arrange();
    licenseService.setPlan(root.id, { rbac: true, platformOrgRolesPerOrgLimit: 2 });
    await seed.role({ owner: { orgId: root.id }, slug: "root-role", permissions: [] });

    // Action
    const created = await service.createRole({ actor: actor(), slug: "biller", name: "Biller", rules: readMembers });

    // Assert
    expect(created.slug).toBe("biller");
  });

  test("should not count roles when the plan has no cap", async () => {
    // Setup
    const { service, actor, roleStore } = await arrange();
    const count = vi.spyOn(roleStore, "countOrgRolesInOrgTree");

    // Action
    await service.createRole({ actor: actor(), slug: "biller", name: "Biller", rules: readMembers });

    // Assert
    expect(count).not.toHaveBeenCalled();
  });
});
