import { AccessScope, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";
import { PgSqlLock } from "@app/keystore/keystore";

describe("OrgUserMembershipService invite seats on Postgres", () => {
  const h = setupIntegration();

  const seedMembers = async (orgId: string, count: number, status = OrgMembershipStatus.Accepted) => {
    for (let i = 0; i < count; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const user = await h.factories.user();
      // eslint-disable-next-line no-await-in-loop
      await h.db(TableName.Membership).insert({
        scope: AccessScope.Organization,
        scopeOrgId: orgId,
        actorUserId: user.id,
        status
      });
    }
  };

  const userMemberCount = async (orgId: string) => {
    const [{ count }] = await h
      .db(TableName.Membership)
      .where({ scope: AccessScope.Organization, scopeOrgId: orgId })
      .whereNotNull("actorUserId")
      .count({ count: "*" });
    return Number(count);
  };

  test("should admit exactly one of several concurrent invitations when one seat is left", async () => {
    // Setup
    const org = await h.factories.organization();
    await seedMembers(org.id, 3, OrgMembershipStatus.Invited);
    const licenseService = new FakeLicenseService().setPlan(org.id, { identityLimit: 4 });
    const plan = await licenseService.getPlan(org.id);
    const service = buildOrganizationsModule(h.db, { licenseService }).orgUserMembershipService;
    const invitees = await Promise.all([h.factories.user(), h.factories.user(), h.factories.user()]);

    // Action
    const results = await Promise.allSettled(
      invitees.map((user) =>
        service.addUserMember({
          orgId: org.id,
          users: [{ userId: user.id, inviteEmail: user.email ?? undefined }],
          status: OrgMembershipStatus.Invited,
          inviteSeatPlan: plan
        })
      )
    );

    // Assert
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const refused = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(refused).toHaveLength(2);
    refused.forEach(({ reason }) => expect((reason as Error).name).toBe("InviteUser"));
    expect(await userMemberCount(org.id)).toBe(4);
  });

  test("should wait for a legacy pod holding the org's invite seat lock and count what it added", async () => {
    // Setup
    const org = await h.factories.organization();
    await seedMembers(org.id, 2, OrgMembershipStatus.Invited);
    const licenseService = new FakeLicenseService().setPlan(org.id, { identityLimit: 3 });
    const plan = await licenseService.getPlan(org.id);
    const service = buildOrganizationsModule(h.db, { licenseService }).orgUserMembershipService;
    const [heldInvitee, invitee] = await Promise.all([h.factories.user(), h.factories.user()]);
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = h.db.transaction(async (trx) => {
      await trx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.OrgInviteSeats(org.id)]);
      locked();
      await released;
      await trx(TableName.Membership).insert({
        scope: AccessScope.Organization,
        scopeOrgId: org.id,
        actorUserId: heldInvitee.id,
        status: OrgMembershipStatus.Invited
      });
    });
    await lockTaken;

    // Action
    let settled = false;
    const result = service
      .addUserMember({
        orgId: org.id,
        users: [{ userId: invitee.id }],
        status: OrgMembershipStatus.Invited,
        inviteSeatPlan: plan
      })
      .finally(() => {
        settled = true;
      });
    // The add can reject while the test awaits the holder, before the assertion attaches a handler, which Vitest
    // reports as an unhandled rejection.
    result.catch(() => {});
    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });
    const settledWhileHeld = settled;
    release();
    await holder;

    // Assert
    expect(settledWhileHeld).toBe(false);
    await expect(result).rejects.toThrow("This organization has none left.");
    expect(await userMemberCount(org.id)).toBe(3);
  });

  test("should count invited members, accepted members and the org's machine identities as seat holders", async () => {
    // Setup
    const org = await h.factories.organization();
    await seedMembers(org.id, 1, OrgMembershipStatus.Invited);
    await seedMembers(org.id, 1);
    await h.db(TableName.Identity).insert({ name: "robot", orgId: org.id });
    const licenseService = new FakeLicenseService().setPlan(org.id, { identityLimit: 3 });
    const plan = await licenseService.getPlan(org.id);
    const service = buildOrganizationsModule(h.db, { licenseService }).orgUserMembershipService;
    const invitee = await h.factories.user();

    // Action
    const result = service.addUserMember({
      orgId: org.id,
      users: [{ userId: invitee.id }],
      status: OrgMembershipStatus.Invited,
      inviteSeatPlan: plan
    });

    // Assert
    await expect(result).rejects.toThrow("This organization has none left.");
    expect(await userMemberCount(org.id)).toBe(2);
  });
});
