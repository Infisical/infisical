import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { ActorType } from "@app/lib/auth/actor-types";

import { actorContext, actorOrg, userPrincipal } from "../../testing/actor-context-fixture";
import { buildOrganizations } from "../../testing/build-organizations";

const arrange = async ({
  role = OrgMembershipRole.Admin,
  newPrivilegeSystem = true
}: { role?: string; newPrivilegeSystem?: boolean } = {}) => {
  const accessControl = buildAccessControl();
  const { organizationStore, organizationsService } = buildOrganizations(accessControl);
  if (!organizationsService) throw new Error("buildOrganizations needs Access Control's membership service");
  const root = actorOrg({ shouldUseNewPrivilegeSystem: newPrivilegeSystem });
  const subOrg = actorOrg({ rootOrgId: root.id, parentOrgId: root.id });
  organizationStore.add(root);
  organizationStore.add(subOrg);
  const principal = userPrincipal({ username: "ada@acme.com" });
  for (const orgId of [root.id, subOrg.id]) {
    // eslint-disable-next-line no-await-in-loop
    await accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId: principal.id },
      roles: [{ role }]
    });
  }
  return {
    service: organizationsService,
    organizationStore,
    seed: accessControl.seed,
    root,
    subOrg,
    principal,
    inRoot: () => actorContext({ principal, org: root }),
    inSubOrg: () => actorContext({ principal, org: subOrg })
  };
};

describe("OrganizationsService.getOrganization", () => {
  test("should give the root org with the instance's session lifetime and its newest PAM project", async () => {
    // Setup
    const { service, organizationStore, root, inRoot } = await arrange();
    const pamProjectId = randomUUID();
    organizationStore.pamProjects.set(root.id, pamProjectId);

    // Action
    const organization = await service.getOrganization({ actor: inRoot(), orgId: root.id });

    // Assert
    expect(organization).toMatchObject({ id: root.id, userTokenExpiration: "90d", pamProjectId });
  });

  test("should give the sub-org when the actor is in one", async () => {
    // Setup
    const { service, subOrg, inSubOrg } = await arrange();

    // Action
    const organization = await service.getOrganization({ actor: inSubOrg(), orgId: subOrg.id });

    // Assert
    expect(organization).toMatchObject({ id: subOrg.id, pamProjectId: null });
  });

  test("should refuse a non-member", async () => {
    // Setup
    const { service, root } = await arrange();
    const stranger = actorContext({ principal: userPrincipal(), org: root });

    // Action
    const result = service.getOrganization({ actor: stranger, orgId: root.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("OrganizationsService.listUserOrganizations", () => {
  test("should leave out orgs the user is only invited to", async () => {
    // Setup
    const { service, organizationStore, root, principal } = await arrange();
    const invitedTo = actorOrg();
    organizationStore.add(invitedTo);
    organizationStore.addUserMembership({
      orgId: root.id,
      userId: principal.id,
      role: OrgMembershipRole.Admin,
      status: OrgMembershipStatus.Accepted,
      joinedAt: new Date()
    });
    organizationStore.addUserMembership({
      orgId: invitedTo.id,
      userId: principal.id,
      role: OrgMembershipRole.Member,
      status: OrgMembershipStatus.Invited,
      joinedAt: new Date()
    });

    // Action
    const organizations = await service.listUserOrganizations(principal.id);

    // Assert
    expect(organizations.map((organization) => [organization.id, organization.userRole])).toEqual([
      [root.id, OrgMembershipRole.Admin]
    ]);
  });
});

describe("OrganizationsService.listSubOrganizations", () => {
  test("should list only the sub-orgs the user reaches directly or through a group", async () => {
    // Setup
    const { service, organizationStore, seed, root, subOrg, principal } = await arrange();
    const [viaGroup, unreachable] = [
      actorOrg({ name: "via group", rootOrgId: root.id, parentOrgId: root.id }),
      actorOrg({ name: "unreachable", rootOrgId: root.id, parentOrgId: root.id })
    ];
    organizationStore.add(viaGroup);
    organizationStore.add(unreachable);
    const group = await seed.group({ orgId: root.id });
    await seed.groupMember({ groupId: group.id, userId: principal.id });
    await seed.membership({ scope: AccessScope.Organization, orgId: viaGroup.id, actor: { groupId: group.id } });

    // Action
    const accessible = await service.listSubOrganizations({
      rootOrgId: root.id,
      accessibleTo: { actorType: ActorType.USER, actorId: principal.id }
    });
    const all = await service.listSubOrganizations({ rootOrgId: root.id });

    // Assert
    expect(accessible.subOrgs.map((org) => org.id).sort()).toEqual([subOrg.id, viaGroup.id].sort());
    expect(accessible.totalCount).toBe(2);
    expect(all.totalCount).toBe(3);
  });
});

describe("OrganizationsService.findOrganizationBySlug", () => {
  test("should find the org a slug names, and nothing for an unknown slug", async () => {
    // Setup
    const { service, root } = await arrange();

    // Action
    const found = await service.findOrganizationBySlug(`org-${root.id}`);

    // Assert
    expect(found).toEqual({ id: root.id, name: root.name, slug: `org-${root.id}` });
    expect(await service.findOrganizationBySlug("missing-slug")).toBeNull();
  });
});

describe("OrganizationsService.findOrganizationSettings", () => {
  test("should give the org's own session and MCP settings, and nothing for a missing org", async () => {
    // Setup
    const { service, organizationStore, root } = await arrange();
    organizationStore.setSessionSettings(root.id, { mcpEnabled: false, userTokenExpiration: "1d" });

    // Action
    const settings = await service.findOrganizationSettings(root.id);

    // Assert
    expect(settings).toMatchObject({ id: root.id, rootOrgId: null, mcpEnabled: false, userTokenExpiration: "1d" });
    expect(await service.findOrganizationSettings(randomUUID())).toBeNull();
  });
});

describe("OrganizationsService.upgradePrivilegeSystem", () => {
  test("should switch the org to the new privilege system and record who did it", async () => {
    // Setup
    const { service, root, inRoot } = await arrange({ newPrivilegeSystem: false });

    // Action
    const organization = await service.upgradePrivilegeSystem({ actor: inRoot(), orgId: root.id });

    // Assert
    expect(organization).toMatchObject({
      id: root.id,
      shouldUseNewPrivilegeSystem: true,
      privilegeUpgradeInitiatedByUsername: "ada@acme.com"
    });
    expect(organization.privilegeUpgradeInitiatedAt).toBeInstanceOf(Date);
  });

  test("should refuse an org already on the new privilege system", async () => {
    // Setup
    const { service, root, inRoot } = await arrange({ newPrivilegeSystem: true });

    // Action
    const result = service.upgradePrivilegeSystem({ actor: inRoot(), orgId: root.id });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Privilege system already upgraded" }));
  });

  test("should refuse anyone but an admin and change nothing", async () => {
    // Setup
    const { service, organizationStore, root, inRoot } = await arrange({
      role: OrgMembershipRole.Member,
      newPrivilegeSystem: false
    });

    // Action
    const result = service.upgradePrivilegeSystem({ actor: inRoot(), orgId: root.id });

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({
        message: "Insufficient privileges - only the organization admin can upgrade the privilege system."
      })
    );
    expect((await organizationStore.findRootWithAuthMethod(root.id))?.shouldUseNewPrivilegeSystem).toBe(false);
  });

  test("should refuse from a sub-org", async () => {
    // Setup
    const { service, subOrg, inSubOrg } = await arrange({ newPrivilegeSystem: false });

    // Action
    const result = service.upgradePrivilegeSystem({ actor: inSubOrg(), orgId: subOrg.id });

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({ message: "Child organization cannot do this operation" })
    );
  });
});

describe("OrganizationsService errors", () => {
  test("should answer a root org missing from the store as not found", async () => {
    // Setup
    const { service, organizationStore, root, inRoot } = await arrange();
    await organizationStore.deleteById(root.id);
    organizationStore.add({ ...root, rootOrgId: randomUUID() });

    // Action
    const result = service.getOrganization({ actor: inRoot(), orgId: root.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
  });
});
