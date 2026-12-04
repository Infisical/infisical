import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { ActorType } from "@app/lib/auth/actor-types";

import { OrganizationStore } from "../../ce/data-access/organization-store";
import { SubOrgStore } from "./sub-org-store";

describe("SubOrgStore on Postgres", () => {
  const h = setupIntegration();

  const store = () => new SubOrgStore(poolStoreConnection(h.db, () => h.db));
  // Sub-orgs are written by OrganizationStore.
  const writer = () => new OrganizationStore(poolStoreConnection(h.db, () => h.db));

  test("should list only the sub-orgs a user reaches directly or through a group when asked for accessible ones", async () => {
    // Setup
    const root = await h.factories.organization();
    const user = await h.factories.user();
    const [direct, viaGroup, unreachable] = await Promise.all(
      ["Direct", "Via group", "Unreachable"].map((name) =>
        writer().insertSubOrganization({
          id: randomUUID(),
          name,
          slug: `${name.replace(/ /g, "-").toLowerCase()}`,
          rootOrgId: root.id,
          parentOrgId: root.id
        })
      )
    );
    await h.factories.orgMembership({ orgId: direct.id, userId: user.id, role: OrgMembershipRole.Member });
    const [group] = await h.db(TableName.Groups).insert({ orgId: root.id, name: "g", slug: "g-slug" }).returning("*");
    await h.db(TableName.UserGroupMembership).insert({ userId: user.id, groupId: group.id });
    const [groupMembership] = await h
      .db(TableName.Membership)
      .insert({ scope: AccessScope.Organization, scopeOrgId: viaGroup.id, actorGroupId: group.id, isActive: true })
      .returning("*");
    await h.db(TableName.MembershipRole).insert({ membershipId: groupMembership.id, role: OrgMembershipRole.Member });

    // Action
    const accessible = await store().list({
      rootOrgId: root.id,
      accessibleTo: { actorType: ActorType.USER, actorId: user.id }
    });
    const all = await store().list({ rootOrgId: root.id });

    // Assert
    expect(accessible.subOrgs.map((org) => org.id).sort()).toEqual([direct.id, viaGroup.id].sort());
    expect(accessible.totalCount).toBe(2);
    expect(all.totalCount).toBe(3);
    expect(all.subOrgs.map((org) => org.toJSON().name)).toEqual(["Direct", "Unreachable", "Via group"]);
    expect(unreachable.parentOrgId).toBe(root.id);
  });

  test("should find a sub-org only under its own root and by its parent's slug after OrganizationStore renames it", async () => {
    // Setup
    const root = await h.factories.organization();
    const other = await h.factories.organization();
    const team = await writer().insertSubOrganization({
      id: randomUUID(),
      name: "Team",
      slug: "team",
      rootOrgId: root.id,
      parentOrgId: root.id
    });

    // Action
    const renamed = await writer().renameSubOrganization(team.id, { name: "Squad", slug: "squad" });

    // Assert
    expect(await store().findInRoot({ rootOrgId: other.id, id: team.id })).toBeNull();
    expect((await store().findByParentAndSlug({ parentOrgId: root.id, slug: "squad" }))?.id).toBe(team.id);
    expect(renamed).toMatchObject({ name: "Squad", slug: "squad" });
  });
});
