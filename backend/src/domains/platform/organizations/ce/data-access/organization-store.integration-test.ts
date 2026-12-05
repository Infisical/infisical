import { randomUUID } from "node:crypto";

import { Knex } from "knex";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus, ProjectType, TableName } from "@app/db/schemas";
import { poolStoreConnection, ReadFrom } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";

import { describeOrganizationStoreContract, TOrganizationStoreFixture } from "../testing/organization-store-contract";
import { IncidentContactStore } from "./incident-contact-store";
import { OrganizationStore } from "./organization-store";

describe("OrganizationsService organizations for License", () => {
  const h = setupIntegration();

  const build = () => ({
    organizations: buildOrganizationsModule(h.db).organizationsService
  });

  const orgTree = async () => {
    const root = await h.factories.organization();
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    return { root, sub };
  };

  test("should find a sub-org's root, and a root org itself", async () => {
    // Setup
    const { root, sub } = await orgTree();
    const { organizations } = build();

    // Action
    const found = await Promise.all([organizations.findRootOrgId(sub.id), organizations.findRootOrgId(root.id)]);

    // Assert
    expect(found).toEqual([root.id, root.id]);
  });

  test("should find no root for an org that does not exist", async () => {
    // Setup
    const { organizations } = build();

    // Action
    const found = await organizations.findRootOrgId(randomUUID());

    // Assert
    expect(found).toBeNull();
  });

  test("should read an org's name and slug, and nothing for an org that does not exist", async () => {
    // Setup
    const { root } = await orgTree();
    const { organizations } = build();

    // Action
    const found = await Promise.all([
      organizations.findOrganization(root.id),
      organizations.findOrganization(randomUUID())
    ]);

    // Assert
    expect(found).toEqual([{ id: root.id, name: root.name, slug: root.slug }, null]);
  });

  test("should leave ghost users out of the member count", async () => {
    // Setup
    const { root } = await orgTree();
    const member = await h.factories.user();
    const ghost = await h.factories.user({ isGhost: true });
    await h.db(TableName.Membership).insert(
      [member, ghost].map((user) => ({
        scope: AccessScope.Organization,
        scopeOrgId: root.id,
        actorUserId: user.id,
        status: OrgMembershipStatus.Accepted,
        isActive: true
      }))
    );
    const store = new OrganizationStore(poolStoreConnection(h.db));

    // Action
    const found = await store.findAgeAndMemberCount(root.id);

    // Assert
    expect(found?.memberCount).toBe(1);
  });

  test("should read the primary and not the replica when asked for the primary", async () => {
    // Setup
    const { root } = await orgTree();
    const store = new OrganizationStore(
      poolStoreConnection(h.db, () => {
        throw new Error("replica used");
      })
    );

    // Action
    const found = await store.findById(root.id, { readFrom: ReadFrom.Primary });

    // Assert
    expect(found?.id).toBe(root.id);
  });

  test("should read the replica by default", async () => {
    // Setup
    const { root } = await orgTree();
    const replica = vi.fn(() => h.db as Knex);
    const store = new OrganizationStore(poolStoreConnection(h.db, replica));

    // Action
    const found = await store.findById(root.id);

    // Assert
    expect(found?.id).toBe(root.id);
    expect(replica).toHaveBeenCalled();
  });
});

describe("OrganizationStore.findActorOrg", () => {
  const h = setupIntegration();

  const store = () => new OrganizationStore(poolStoreConnection(h.db));

  test("should give a sub-org its root org's sign-in policy", async () => {
    // Setup
    const root = await h.factories.organization({
      authEnforced: true,
      googleSsoAuthEnforced: false,
      bypassOrgAuthEnabled: true
    });
    const sub = await h.factories.organization({
      rootOrgId: root.id,
      parentOrgId: root.id,
      authEnforced: false,
      googleSsoAuthEnforced: true,
      bypassOrgAuthEnabled: false
    });

    // Action
    const found = await store().findActorOrg(sub.id);

    // Assert
    expect(found).toEqual({
      id: sub.id,
      name: sub.name,
      rootOrgId: root.id,
      parentOrgId: root.id,
      shouldUseNewPrivilegeSystem: Boolean(sub.shouldUseNewPrivilegeSystem),
      ssoPolicy: { authEnforced: true, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: true }
    });
  });

  test("should give a root org itself as its root and parent, with its own policy", async () => {
    // Setup
    const root = await h.factories.organization({ googleSsoAuthEnforced: true });

    // Action
    const found = await store().findActorOrg(root.id);

    // Assert
    expect(found).toMatchObject({
      id: root.id,
      rootOrgId: root.id,
      parentOrgId: root.id,
      ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: true, bypassOrgAuthEnabled: false }
    });
  });

  test("should find nothing for an org that does not exist", async () => {
    // Action
    const found = await store().findActorOrg(randomUUID());

    // Assert
    expect(found).toBeNull();
  });
});

describe("Organization stores on Postgres", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TOrganizationStoreFixture> => {
    const connection = poolStoreConnection(h.db, () => h.db);
    return {
      organizationStore: new OrganizationStore(connection),
      incidentContactStore: new IncidentContactStore(connection),
      newOrg: async ({ rootOrgId, shouldUseNewPrivilegeSystem = true } = {}) =>
        (
          await h.factories.organization({
            shouldUseNewPrivilegeSystem,
            ...(rootOrgId ? { rootOrgId, parentOrgId: rootOrgId } : {})
          })
        ).id,
      newUser: async () => (await h.factories.user()).id,
      addUserMembership: async ({
        orgId,
        userId,
        role = OrgMembershipRole.Member,
        status = OrgMembershipStatus.Accepted,
        isActive = true
      }) => {
        const [membership] = await h
          .db(TableName.Membership)
          .insert({ scope: AccessScope.Organization, scopeOrgId: orgId, actorUserId: userId, status, isActive })
          .returning("id");
        await h.db(TableName.MembershipRole).insert({ membershipId: membership.id, role });
      },
      addPamProject: async (orgId) =>
        (await h.factories.project({ orgId, type: ProjectType.PAM, environments: [] })).project.id,
      setMfaSettings: async (orgId, { enforceMfa, allowedMfaMethods, ssoMfaTrust = "none" }) => {
        await h
          .db(TableName.Organization)
          .where({ id: orgId })
          .update({ enforceMfa, allowedMfaMethods: allowedMfaMethods ?? null, ssoMfaTrust });
      },
      setSessionSettings: async (orgId, settings) => {
        await h.db(TableName.Organization).where({ id: orgId }).update(settings);
      }
    };
  };

  describeOrganizationStoreContract("postgres", postgresFixture);

  test("should list an enforcing root org the user belongs to only through a group", async () => {
    // Setup
    const store = new OrganizationStore(poolStoreConnection(h.db, () => h.db));
    const root = await h.factories.organization();
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    await h.db(TableName.Organization).where({ id: root.id }).update({ enforceMfa: true });
    const viaGroup = await h.factories.user();
    const stranger = await h.factories.user();
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: sub.id, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
      .returning("*");
    await h.db(TableName.UserGroupMembership).insert({ groupId: group.id, userId: viaGroup.id, isPending: false });
    const [membership] = await h
      .db(TableName.Membership)
      .insert({ scope: AccessScope.Organization, scopeOrgId: sub.id, actorGroupId: group.id, isActive: true })
      .returning("*");
    await h.db(TableName.MembershipRole).insert({ membershipId: membership.id, role: OrgMembershipRole.Member });

    // Action
    const throughGroup = await store.listMfaEnforcingRootOrgsForUser(viaGroup.id);
    const outsider = await store.listMfaEnforcingRootOrgsForUser(stranger.id);

    // Assert
    expect(throughGroup.map((org) => org.id)).toEqual([root.id]);
    expect(outsider).toEqual([]);
  });

  describe("OrganizationStore last member and last admin reads", () => {
    const store = () => new OrganizationStore(poolStoreConnection(h.db, () => h.db));

    const addMembership = async ({
      orgId,
      userId,
      groupId,
      role = OrgMembershipRole.Member,
      isTemporary = false
    }: {
      orgId: string;
      userId?: string;
      groupId?: string;
      role?: string;
      isTemporary?: boolean;
    }) => {
      const [membership] = await h
        .db(TableName.Membership)
        .insert({
          scope: AccessScope.Organization,
          scopeOrgId: orgId,
          actorUserId: userId ?? null,
          actorGroupId: groupId ?? null,
          status: userId ? OrgMembershipStatus.Accepted : null,
          isActive: true
        })
        .returning("id");
      await h.db(TableName.MembershipRole).insert({
        membershipId: membership.id,
        role,
        isTemporary,
        ...(isTemporary
          ? { temporaryMode: "relative", temporaryRange: "1h", temporaryAccessStartTime: new Date() }
          : {})
      });
    };

    const newGroup = async (orgId: string, memberIds: string[]) => {
      const [group] = await h
        .db(TableName.Groups)
        .insert({ orgId, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
        .returning("*");
      if (memberIds.length) {
        await h
          .db(TableName.UserGroupMembership)
          .insert(memberIds.map((userId) => ({ groupId: group.id, userId, isPending: false })));
      }
      await addMembership({ orgId, groupId: group.id });
      return group.id as string;
    };

    test("should not count a ghost user as someone who can sign in", async () => {
      // Setup
      const org = await h.factories.organization();
      const user = await h.factories.user();
      const ghost = await h.factories.user({ isGhost: true });
      await addMembership({ orgId: org.id, userId: user.id, role: OrgMembershipRole.Admin });
      await addMembership({ orgId: org.id, userId: ghost.id, role: OrgMembershipRole.Admin });

      // Action
      const orgs = await store().listOrgsWhereUserIsLastMember(user.id);

      // Assert
      expect(orgs.map((found) => found.id)).toEqual([org.id]);
    });

    test("should keep an org someone else reaches through a group, and list it while the group is empty", async () => {
      // Setup
      const withMember = await h.factories.organization();
      const empty = await h.factories.organization();
      const user = await h.factories.user();
      const other = await h.factories.user();
      await addMembership({ orgId: withMember.id, userId: user.id });
      await addMembership({ orgId: empty.id, userId: user.id });
      await newGroup(withMember.id, [other.id]);
      await newGroup(empty.id, [user.id]);

      // Action
      const orgs = await store().listOrgsWhereUserIsLastMember(user.id);

      // Assert
      expect(orgs.map((found) => found.id)).toEqual([empty.id]);
    });

    test("should count only permanent admin roles, on the user and on the others", async () => {
      // Setup
      const temporaryOwn = await h.factories.organization();
      const temporaryOther = await h.factories.organization();
      const user = await h.factories.user();
      const other = await h.factories.user();
      await addMembership({
        orgId: temporaryOwn.id,
        userId: user.id,
        role: OrgMembershipRole.Admin,
        isTemporary: true
      });
      await addMembership({ orgId: temporaryOther.id, userId: user.id, role: OrgMembershipRole.Admin });
      await addMembership({
        orgId: temporaryOther.id,
        userId: other.id,
        role: OrgMembershipRole.Admin,
        isTemporary: true
      });

      // Action
      const orgs = await store().listOrgsWhereUserIsLastAdmin(user.id);

      // Assert
      expect(orgs.map((found) => found.id)).toEqual([temporaryOther.id]);
    });
  });
});

describe("OrganizationsService organization names", () => {
  const h = setupIntegration();

  const build = () => buildOrganizationsModule(h.db).organizationsService;

  const orgTree = async () => {
    const root = await h.factories.organization();
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const other = await h.factories.organization();
    return { root, sub, other };
  };

  describe("OrganizationsService.listOrgTreeNames", () => {
    test("should list the whole tree and nothing else, whichever org of the tree is given", async () => {
      // Setup
      const { root, sub } = await orgTree();
      const organizations = build();

      // Action
      const [fromRoot, fromSub] = await Promise.all([
        organizations.listOrgTreeNames(root.id),
        organizations.listOrgTreeNames(sub.id)
      ]);

      // Assert
      const expected = [
        { id: root.id, name: root.name, rootOrgId: null },
        { id: sub.id, name: sub.name, rootOrgId: root.id }
      ];
      expect(fromRoot).toEqual(expect.arrayContaining(expected));
      expect(fromRoot).toHaveLength(2);
      expect(fromSub).toEqual(expect.arrayContaining(expected));
      expect(fromSub).toHaveLength(2);
    });

    test("should list nothing for an org that does not exist", async () => {
      // Action
      const names = await build().listOrgTreeNames(randomUUID());

      // Assert
      expect(names).toEqual([]);
    });
  });

  describe("OrganizationsService.listAllOrgNames", () => {
    test("should list every org on the instance, roots and sub-orgs", async () => {
      // Setup
      const { root, sub, other } = await orgTree();

      // Action
      const names = await build().listAllOrgNames();

      // Assert
      expect(names).toEqual(
        expect.arrayContaining([
          { id: root.id, name: root.name, rootOrgId: null },
          { id: sub.id, name: sub.name, rootOrgId: root.id },
          { id: other.id, name: other.name, rootOrgId: null }
        ])
      );
    });
  });

  describe("OrganizationsService.listRootOrganizations", () => {
    test("should list only root orgs whose name or slug matches, ignoring case", async () => {
      // Setup
      const tag = randomUUID().slice(0, 8);
      const byName = await h.factories.organization({ name: `Acme ${tag}`, slug: `a-${randomUUID()}` });
      const bySlug = await h.factories.organization({ name: `b-${randomUUID()}`, slug: `acme-${tag}` });
      await h.factories.organization({ name: `acme ${tag} sub`, rootOrgId: byName.id, parentOrgId: byName.id });

      // Action
      const page = await build().listRootOrganizations({ search: `ACME ${tag}`.toLowerCase(), limit: 10, offset: 0 });
      const slugPage = await build().listRootOrganizations({ search: `acme-${tag}`, limit: 10, offset: 0 });

      // Assert
      expect(page).toEqual({ organizations: [{ id: byName.id, name: byName.name, slug: byName.slug }], totalCount: 1 });
      expect(slugPage.organizations.map((org) => org.id)).toEqual([bySlug.id]);
    });

    test("should match % and _ in the search literally", async () => {
      // Setup
      const tag = randomUUID().slice(0, 8);
      const percent = await h.factories.organization({ name: `${tag} 50%` });
      await h.factories.organization({ name: `${tag} 500` });
      await h.factories.organization({ name: `${tag} 5x0` });

      // Action
      const [percentPage, underscorePage] = await Promise.all([
        build().listRootOrganizations({ search: `${tag} 50%`, limit: 10, offset: 0 }),
        build().listRootOrganizations({ search: `${tag} 5_0`, limit: 10, offset: 0 })
      ]);

      // Assert
      expect(percentPage.organizations.map((org) => org.id)).toEqual([percent.id]);
      expect(underscorePage).toEqual({ organizations: [], totalCount: 0 });
    });

    test("should page by name and count every match, not just the page", async () => {
      // Setup
      const tag = randomUUID().slice(0, 8);
      await h.factories.organization({ name: `${tag} c` });
      const a = await h.factories.organization({ name: `${tag} a` });
      const b = await h.factories.organization({ name: `${tag} b` });

      // Action
      const page = await build().listRootOrganizations({ search: tag, limit: 2, offset: 0 });
      const next = await build().listRootOrganizations({ search: tag, limit: 2, offset: 1 });

      // Assert
      expect(page.organizations.map((org) => org.id)).toEqual([a.id, b.id]);
      expect(page.totalCount).toBe(3);
      expect(next.organizations.map((org) => org.name)).toEqual([`${tag} b`, `${tag} c`]);
    });
  });
});
