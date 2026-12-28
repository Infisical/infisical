import { AccessScope, OrgMembershipRole, TableName } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";

import { AccessControlEeModule } from "../../module";

describe("GroupManagementService on Postgres", () => {
  const h = setupIntegration();

  const groups = () => new AccessControlEeModule({ db: h.db }).groupManagementService;

  test("should create a group with an org membership holding a custom role, and read both back", async () => {
    // Setup
    const org = await h.factories.organization();
    const [customRole] = await h
      .db(TableName.Role)
      .insert({ orgId: org.id, name: "Biller", slug: "biller", permissions: JSON.stringify([]) })
      .returning("*");

    // Action
    const group = await groups().createGroup({
      orgId: org.id,
      name: "Billing",
      slug: "billing",
      role: { slug: "biller", customRoleId: customRole.id }
    });

    // Assert
    const found = await groups().findOrgGroup({ orgId: org.id, groupId: group.id });
    expect(found?.group).toMatchObject({ id: group.id, orgId: org.id, name: "Billing", slug: "billing" });
    expect(found?.roles).toEqual([
      expect.objectContaining({ role: "custom", customRoleId: customRole.id, customRoleSlug: "biller" })
    ]);
    const listed = await groups().listOrgGroups(org.id);
    expect(
      listed.map(({ group: { id, orgId, name, slug }, role, roleId }) => ({ id, orgId, name, slug, role, roleId }))
    ).toEqual([
      { id: group.id, orgId: org.id, name: "Billing", slug: "billing", role: "custom", roleId: customRole.id }
    ]);
  });

  test("should refuse a name the org's other group uses and leave no group or membership behind", async () => {
    // Setup
    const org = await h.factories.organization();
    await groups().createGroup({
      orgId: org.id,
      name: "Team",
      slug: "team-one",
      role: { slug: OrgMembershipRole.Member, customRoleId: null }
    });

    // Action
    const result = groups().createGroup({
      orgId: org.id,
      name: "Team",
      slug: "team-two",
      role: { slug: OrgMembershipRole.Member, customRoleId: null }
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    expect(await h.db(TableName.Groups).where({ orgId: org.id })).toHaveLength(1);
    const memberships = await h
      .db(TableName.Membership)
      .where({ scopeOrgId: org.id, scope: AccessScope.Organization })
      .whereNotNull("actorGroupId");
    expect(memberships).toHaveLength(1);
  });

  test("should rename and replace the org role together, and roll both back when the rename collides", async () => {
    // Setup
    const org = await h.factories.organization();
    const member = { slug: OrgMembershipRole.Member, customRoleId: null };
    const first = await groups().createGroup({ orgId: org.id, name: "One", slug: "one-slug", role: member });
    await groups().createGroup({ orgId: org.id, name: "Two", slug: "two-slug", role: member });

    // Action
    const renamed = await groups().updateGroup({
      orgId: org.id,
      groupId: first.id,
      rename: { name: "Uno" },
      role: { slug: OrgMembershipRole.Admin, customRoleId: null }
    });
    const collision = groups().updateGroup({
      orgId: org.id,
      groupId: first.id,
      rename: { slug: "two-slug" },
      role: { slug: OrgMembershipRole.NoAccess, customRoleId: null }
    });

    // Assert
    expect(renamed).toMatchObject({ name: "Uno", slug: "one-slug" });
    await expect(collision).rejects.toBeInstanceOf(RuleViolationError);
    const found = await groups().findOrgGroup({ orgId: org.id, groupId: first.id });
    expect(found?.group.slug).toBe("one-slug");
    expect(found?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Admin]);
  });

  test("should create and rename a group on the caller's transaction, rolled back with it", async () => {
    // Setup
    const org = await h.factories.organization();
    const role = { slug: OrgMembershipRole.NoAccess, customRoleId: null };

    // Action
    const result = h.db.transaction(async (trx) => {
      const tx = groups().within(sealKnexTransaction(trx));
      const group = await tx.createGroup({ orgId: org.id, name: "Ops", slug: "ops", role });
      await tx.renameGroup({ groupId: group.id, name: "Operations" });
      throw new Error("caller failed");
    });

    // Assert
    await expect(result).rejects.toThrow("caller failed");
    expect(await h.db(TableName.Groups).where({ orgId: org.id })).toHaveLength(0);
  });

  test("should rename a group on the caller's transaction, refusing a name the org's other group uses", async () => {
    // Setup
    const org = await h.factories.organization();
    const role = { slug: OrgMembershipRole.NoAccess, customRoleId: null };
    await groups().createGroup({ orgId: org.id, name: "Taken", slug: "taken", role });
    const group = await groups().createGroup({ orgId: org.id, name: "Ops", slug: "ops", role });

    // Action
    const renamed = await h.db.transaction((trx) =>
      groups().within(sealKnexTransaction(trx)).renameGroup({ groupId: group.id, name: "Operations" })
    );
    const refused = h.db.transaction((trx) =>
      groups().within(sealKnexTransaction(trx)).renameGroup({ groupId: group.id, name: "Taken" })
    );

    // Assert
    expect(renamed).toMatchObject({ id: group.id, name: "Operations", slug: "ops" });
    await expect(refused).rejects.toBeInstanceOf(RuleViolationError);
  });
});
