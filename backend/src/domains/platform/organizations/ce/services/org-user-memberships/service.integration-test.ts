import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TableName, TMemberships } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";

const ROLLBACK = new Error("rollback");

// Callers that own the transaction (the admin console, ghost users) write through within(tx). The writes must share their tx.
describe("OrgUserMembershipService.within on Postgres", () => {
  const h = setupIntegration();

  const build = () => buildOrganizationsModule(h.db).orgUserMembershipService;

  const membershipsOf = (userId: string) =>
    h.db(TableName.Membership).where("actorUserId", userId).select<TMemberships[]>("*");

  test("should add an invited user with the invite address and return the row written", async () => {
    // Setup
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const service = build();

    // Action
    const membership = await h.db.transaction((trx) =>
      service.within(sealKnexTransaction(trx)).addMember({
        orgId: org.id,
        actor: Actor.user(user.id),
        roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }],
        customRoleIds: new Map(),
        status: OrgMembershipStatus.Invited,
        inviteEmail: "invitee@example.com"
      })
    );

    // Assert
    const [row] = await membershipsOf(user.id);
    expect(row).toMatchObject({
      id: membership.id,
      scope: AccessScope.Organization,
      scopeOrgId: org.id,
      status: OrgMembershipStatus.Invited,
      inviteEmail: "invitee@example.com",
      isActive: true
    });
    const roles = (await h.db(TableName.MembershipRole).where({ membershipId: row.id }).select("role")) as {
      role: string;
    }[];
    expect(roles.map((role) => role.role)).toEqual([OrgMembershipRole.Admin]);
  });

  test("should write nothing when the caller's transaction rolls back after the add", async () => {
    // Setup
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const service = build();

    // Action
    const attempt = h.db.transaction(async (trx) => {
      await service.within(sealKnexTransaction(trx)).addMember({
        orgId: org.id,
        actor: Actor.user(user.id),
        roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }],
        customRoleIds: new Map(),
        status: OrgMembershipStatus.Accepted
      });
      throw ROLLBACK;
    });

    // Assert
    await expect(attempt).rejects.toBe(ROLLBACK);
    expect(await membershipsOf(user.id)).toEqual([]);
  });
});
