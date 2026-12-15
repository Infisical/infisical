import { OrgMembershipRole, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";
import { buildUserAccountsModule } from "@app/domains/platform/user-accounts/ce/testing/user-accounts-module";

import { ScimEventStore } from "../../data-access/scim-event-store";
import { ScimTokenStore } from "../../data-access/scim-token-store";
import { ScimToken } from "../../models/scim-token";
import { unused } from "../../testing/build-user-federation-ee";
import { ScimService } from "./service";

const DAY_MS = 86400 * 1000;

describe("ScimService.notifyExpiringTokens on Postgres", () => {
  const h = setupIntegration();

  const arrange = () => {
    const connection = poolStoreConnection(h.db, () => h.db);
    const scimTokenStore = new ScimTokenStore(connection);
    const mailer = new FakeMailer();
    const scimService = new ScimService(
      scimTokenStore,
      new ScimEventStore(connection),
      unused(),
      unused(),
      unused(),
      mailer,
      { authSecret: "test-auth-secret", siteUrl: "https://app.example.com" },
      buildOrganizationsModule(h.db).organizationsService,
      accessControlServices(h.db).membershipService,
      buildUserAccountsModule(h.db).userService
    );
    const addOrgRow = async (
      orgId: string,
      {
        status,
        isActive = true,
        role = OrgMembershipRole.Admin,
        user = {}
      }: {
        status: string | null;
        isActive?: boolean;
        role?: string;
        user?: { email?: string | null; isGhost?: boolean };
      }
    ) => {
      const created = await h.factories.user({
        ...(user.email !== undefined && { email: user.email }),
        ...(user.isGhost !== undefined && { isGhost: user.isGhost })
      });
      const [membership] = (await h
        .db(TableName.Membership)
        .insert({ scope: "organization", scopeOrgId: orgId, actorUserId: created.id, status, isActive })
        .returning("id")) as { id: string }[];
      await h.db(TableName.MembershipRole).insert({ membershipId: membership.id, role });
      return created;
    };
    const expiringToken = (orgId: string) =>
      scimTokenStore.insert(
        ScimToken.create({ orgId, description: "okta", ttlDays: 30 }, new Date(Date.now() - 27 * DAY_MS))
      );
    const sentFor = (orgId: string) =>
      mailer.sent.filter(({ substitutions }) =>
        (substitutions as { url: string }).url.includes(`/organizations/${orgId}/`)
      );
    return { scimService, scimTokenStore, addOrgRow, expiringToken, sentFor };
  };

  test("should mail the org's admins whose own row is set and not invited, active or not, under the org's name", async () => {
    // Setup
    const { scimService, scimTokenStore, addOrgRow, expiringToken, sentFor } = arrange();
    const org = await h.factories.organization();
    const accepted = await addOrgRow(org.id, { status: OrgMembershipStatus.Accepted });
    const inactive = await addOrgRow(org.id, { status: OrgMembershipStatus.Accepted, isActive: false });
    await addOrgRow(org.id, { status: OrgMembershipStatus.Invited });
    await addOrgRow(org.id, { status: null });
    await addOrgRow(org.id, { status: OrgMembershipStatus.Accepted, role: OrgMembershipRole.Member });
    await addOrgRow(org.id, { status: OrgMembershipStatus.Accepted, user: { isGhost: true } });
    await addOrgRow(org.id, { status: OrgMembershipStatus.Accepted, user: { email: null } });
    const token = await expiringToken(org.id);

    // Action
    await scimService.notifyExpiringTokens();

    // Assert
    const sent = sentFor(org.id);
    expect(sent).toHaveLength(1);
    expect([...sent[0].recipients].sort()).toEqual([accepted.email, inactive.email].sort());
    expect((sent[0].substitutions as { orgName: string }).orgName).toBe(org.name);
    expect((await scimTokenStore.findById(token.id))?.isExpiryNotified).toBe(true);
  });

  test("should leave a token of an org with no admin to mail unnotified", async () => {
    // Setup
    const { scimService, scimTokenStore, addOrgRow, expiringToken, sentFor } = arrange();
    const org = await h.factories.organization();
    await addOrgRow(org.id, { status: OrgMembershipStatus.Invited });
    const token = await expiringToken(org.id);

    // Action
    await scimService.notifyExpiringTokens();

    // Assert
    expect(sentFor(org.id)).toEqual([]);
    expect((await scimTokenStore.findById(token.id))?.isExpiryNotified).toBe(false);
  });
});
