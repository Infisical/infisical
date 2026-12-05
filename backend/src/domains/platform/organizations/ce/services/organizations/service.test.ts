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
  test("should list a row per role of each direct root membership, leaving out invitations and sub-orgs", async () => {
    // Setup
    const { service, organizationStore, seed, root, principal } = await arrange();
    const [invitedTo, viaGroup, inactive] = [actorOrg(), actorOrg(), actorOrg()];
    [invitedTo, viaGroup, inactive].forEach((org) => organizationStore.add(org));
    const invitation = { scope: AccessScope.Organization, actor: { userId: principal.id } } as const;
    await seed.membership({ ...invitation, orgId: invitedTo.id, status: OrgMembershipStatus.Invited });
    await seed.membership({
      ...invitation,
      orgId: inactive.id,
      status: OrgMembershipStatus.Accepted,
      isActive: false,
      roles: [{ role: OrgMembershipRole.Member }, { role: OrgMembershipRole.NoAccess }]
    });
    const group = await seed.group({ orgId: viaGroup.id });
    await seed.groupMember({ groupId: group.id, userId: principal.id });
    await seed.membership({ scope: AccessScope.Organization, orgId: viaGroup.id, actor: { groupId: group.id } });

    // Action
    const organizations = await service.listUserOrganizations(principal.id);

    // Assert
    expect(
      organizations.map((organization) => [organization.id, organization.userRole, organization.userStatus]).sort()
    ).toEqual(
      [
        [root.id, OrgMembershipRole.Admin, null],
        [inactive.id, OrgMembershipRole.Member, OrgMembershipStatus.Accepted],
        [inactive.id, OrgMembershipRole.NoAccess, OrgMembershipStatus.Accepted]
      ].sort()
    );
  });
});

describe("OrganizationsService.listUserOrganizationsWithSubOrgs", () => {
  test("should list each directly joined root with the sub-orgs the user reaches directly or through a group", async () => {
    // Setup
    const { service, organizationStore, seed, root, subOrg, principal } = await arrange();
    const [viaGroup, unjoined] = [
      actorOrg({ rootOrgId: root.id, parentOrgId: root.id }),
      actorOrg({ rootOrgId: root.id, parentOrgId: root.id })
    ];
    const groupOnlyRoot = actorOrg();
    const groupOnlyRootSub = actorOrg({ rootOrgId: groupOnlyRoot.id, parentOrgId: groupOnlyRoot.id });
    [viaGroup, unjoined, groupOnlyRoot, groupOnlyRootSub].forEach((org) => organizationStore.add(org));
    const group = await seed.group({ orgId: root.id });
    await seed.groupMember({ groupId: group.id, userId: principal.id, isPending: true });
    for (const orgId of [viaGroup.id, subOrg.id, groupOnlyRoot.id, groupOnlyRootSub.id]) {
      // eslint-disable-next-line no-await-in-loop
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
    }

    // Action
    const organizations = await service.listUserOrganizationsWithSubOrgs(principal.id);

    // Assert
    expect(
      organizations.map((organization) => [
        organization.id,
        organization.subOrganizations.map((subOrganization) => subOrganization.id).sort()
      ])
    ).toEqual([[root.id, [subOrg.id, viaGroup.id].sort()]]);
  });
});

describe("OrganizationsService.listMfaEnforcingOrgs", () => {
  test("should list the enforcing roots the user actively belongs to anywhere in the tree, once each", async () => {
    // Setup
    const { service, organizationStore, seed, root, principal } = await arrange();
    const [throughGroup, inactive, invited, loose] = [actorOrg(), actorOrg(), actorOrg(), actorOrg()];
    const throughGroupSub = actorOrg({ rootOrgId: throughGroup.id, parentOrgId: throughGroup.id });
    [throughGroup, throughGroupSub, inactive, invited, loose].forEach((org) => organizationStore.add(org));
    [root, throughGroup, inactive, invited].forEach((org) =>
      organizationStore.mfaSettings.set(org.id, { enforceMfa: true, allowedMfaMethods: null, ssoMfaTrust: "none" })
    );
    const group = await seed.group({ orgId: throughGroup.id });
    await seed.groupMember({ groupId: group.id, userId: principal.id });
    await seed.membership({
      scope: AccessScope.Organization,
      orgId: throughGroupSub.id,
      actor: { groupId: group.id },
      status: OrgMembershipStatus.Accepted
    });
    const direct = { scope: AccessScope.Organization, actor: { userId: principal.id } } as const;
    await seed.membership({ ...direct, orgId: inactive.id, status: OrgMembershipStatus.Accepted, isActive: false });
    await seed.membership({ ...direct, orgId: invited.id, status: OrgMembershipStatus.Invited });
    await seed.membership({ ...direct, orgId: loose.id, status: OrgMembershipStatus.Accepted });

    // Action
    const enforcing = await service.listMfaEnforcingOrgs(principal.id);

    // Assert
    expect(enforcing.map((org) => org.id).sort()).toEqual([root.id, throughGroup.id].sort());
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

describe("OrganizationsService org auth methods", () => {
  test("should give each read the method the directory reports for the org, and none otherwise", async () => {
    // Setup
    const { service, organizationStore, seed, root, subOrg, principal } = await arrange();
    const other = actorOrg();
    organizationStore.add(other, "other-slug");
    organizationStore.authMethods.set(root.id, "oidc");
    organizationStore.authMethods.set(subOrg.id, "saml");
    await seed.membership({ scope: AccessScope.Organization, orgId: other.id, actor: { userId: principal.id } });

    // Action
    const [asRoot, bySlug, withMethod, subOrgWithMethod, otherRoot] = await Promise.all([
      service.findRootOrganization(root.id),
      service.findRootOrganizationBySlug(`org-${root.id}`),
      service.findOrganizationWithAuthMethod(root.id),
      service.findOrganizationWithAuthMethod(subOrg.id),
      service.findRootOrganization(other.id)
    ]);
    const listed = await service.listUserOrganizations(principal.id);
    const tree = await service.listUserOrganizationsWithSubOrgs(principal.id);

    // Assert
    expect([asRoot, bySlug, withMethod].map((org) => org?.orgAuthMethod)).toEqual(["oidc", "oidc", "oidc"]);
    expect(subOrgWithMethod?.orgAuthMethod).toBe("saml");
    expect(otherRoot?.orgAuthMethod).toBe("");
    expect(Object.fromEntries(listed.map((org) => [org.id, org.orgAuthMethod]))).toEqual({
      [root.id]: "oidc",
      [other.id]: ""
    });
    expect(Object.fromEntries(tree.map((org) => [org.id, org.orgAuthMethod]))).toEqual({
      [root.id]: "oidc",
      [other.id]: ""
    });
    expect(await service.findRootOrganization(subOrg.id)).toBeNull();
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
    expect((await organizationStore.findRootRow(root.id))?.shouldUseNewPrivilegeSystem).toBe(false);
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
