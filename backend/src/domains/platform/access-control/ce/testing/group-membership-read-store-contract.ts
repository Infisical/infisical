import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { OrderByDirection } from "@app/lib/types";

import { GroupMembershipOrderBy, TGroupMembershipReadStore } from "../services/dependencies";
import { TGrantSeeder } from "./grant-fixture";
import { InMemoryGrantSeeder } from "./in-memory-grant-seeder";
import { InMemoryGrantStore } from "./in-memory-grant-store";
import { InMemoryGroupMembershipReadStore } from "./in-memory-group-membership-read-store";

export type TGroupMembershipReadStoreFixture = {
  store: TGroupMembershipReadStore;
  seed: TGrantSeeder;
  newOrg: () => Promise<string>;
  newProject: (orgId: string) => Promise<string>;
};

export const inMemoryGroupMembershipReadStoreFixture = async (): Promise<TGroupMembershipReadStoreFixture> => {
  const grantStore = new InMemoryGrantStore();
  return {
    store: new InMemoryGroupMembershipReadStore(grantStore),
    seed: new InMemoryGrantSeeder(grantStore),
    newOrg: async () => randomUUID(),
    newProject: async () => randomUUID()
  };
};

export const describeGroupMembershipReadStoreContract = (
  name: string,
  setup: () => Promise<TGroupMembershipReadStoreFixture>
) => {
  const arrange = async () => {
    const fixture = await setup();
    const orgId = await fixture.newOrg();
    const scope = { scope: AccessScope.Organization as const, orgId };
    const linkGroup = async (groupName: string, roles = [{ role: OrgMembershipRole.Member }]) => {
      const group = await fixture.seed.group({ orgId, name: groupName, slug: `${groupName}-${randomUUID()}` });
      const membership = await fixture.seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { groupId: group.id },
        roles
      });
      return { group, membership };
    };
    return { ...fixture, orgId, scope, linkGroup };
  };

  describe(`GroupMembershipReadStore contract (${name})`, () => {
    test("should find a group's membership with the group's name and its roles", async () => {
      // Setup
      const { store, scope, linkGroup } = await arrange();
      const { group, membership } = await linkGroup("platform", [
        { role: OrgMembershipRole.Member },
        { role: OrgMembershipRole.Admin }
      ]);

      // Action
      const found = await store.findGroupMembership(scope, group.id);

      // Assert
      expect(found?.id).toBe(membership.id);
      expect(found?.group).toEqual({ id: group.id, name: "platform", slug: group.slug, orgId: group.orgId });
      expect(found?.roles.map((role) => role.role).sort()).toEqual([OrgMembershipRole.Admin, OrgMembershipRole.Member]);
    });

    test("should not find a group's membership in another org", async () => {
      // Setup
      const { store, linkGroup, newOrg } = await arrange();
      const { group } = await linkGroup("platform");
      const otherOrgId = await newOrg();

      // Action
      const found = await store.findGroupMembership({ scope: AccessScope.Organization, orgId: otherOrgId }, group.id);

      // Assert
      expect(found).toBeNull();
    });

    test("should not list a group's project membership among the org's", async () => {
      // Setup
      const { store, scope, seed, orgId, newProject } = await arrange();
      const projectId = await newProject(orgId);
      const group = await seed.group({ orgId });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { groupId: group.id } });

      // Action
      const listed = await store.listGroupMemberships(scope, {});

      // Assert
      expect(listed).toEqual({ memberships: [], totalCount: 0 });
    });

    test("should filter by name and role and count every match beyond the page", async () => {
      // Setup
      const { store, scope, linkGroup } = await arrange();
      await linkGroup("alpha-admins", [{ role: OrgMembershipRole.Admin }]);
      await linkGroup("alpha-members", [{ role: OrgMembershipRole.Member }]);
      await linkGroup("alpha-more-admins", [{ role: OrgMembershipRole.Admin }]);
      await linkGroup("beta-admins", [{ role: OrgMembershipRole.Admin }]);

      // Action
      const listed = await store.listGroupMemberships(scope, {
        search: "ALPHA",
        roles: [OrgMembershipRole.Admin],
        limit: 1
      });

      // Assert
      expect(listed.totalCount).toBe(2);
      expect(listed.memberships.map((membership) => membership.group.name)).toEqual(["alpha-admins"]);
    });

    test("should order by name descending and page with an offset", async () => {
      // Setup
      const { store, scope, linkGroup } = await arrange();
      await linkGroup("a-group");
      await linkGroup("b-group");
      await linkGroup("c-group");

      // Action
      const listed = await store.listGroupMemberships(scope, {
        orderBy: GroupMembershipOrderBy.Name,
        orderDirection: OrderByDirection.DESC,
        offset: 1,
        limit: 2
      });

      // Assert
      expect(listed.memberships.map((membership) => membership.group.name)).toEqual(["b-group", "a-group"]);
      expect(listed.totalCount).toBe(3);
    });

    test("should return every role of a listed group even when filtering by one of them", async () => {
      // Setup
      const { store, scope, linkGroup } = await arrange();
      await linkGroup("mixed", [{ role: OrgMembershipRole.Admin }, { role: OrgMembershipRole.Member }]);

      // Action
      const listed = await store.listGroupMemberships(scope, { roles: [OrgMembershipRole.Admin] });

      // Assert
      expect(listed.memberships[0].roles.map((role) => role.role).sort()).toEqual([
        OrgMembershipRole.Admin,
        OrgMembershipRole.Member
      ]);
    });
  });
};
