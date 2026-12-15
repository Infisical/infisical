import { OrgMembershipStatus, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";
import { UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { buildUserAccountsModule } from "@app/domains/platform/user-accounts/ce/testing/user-accounts-module";
import { crypto } from "@app/lib/crypto/cryptography";

import { resolveAndAdmitExternalAccount } from "./account-admission";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

describe("resolveAndAdmitExternalAccount on Postgres", () => {
  const h = setupIntegration();

  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
  });

  afterAll(() => {
    delete process.env.FIPS_ENABLED;
  });

  test("should add the account a resolved sign-in names to the org once", async () => {
    // Setup
    const { federatedAccountService } = buildUserAccountsModule(h.db);
    const { orgUserMembershipService } = buildOrganizationsModule(h.db);
    const org = await h.factories.organization();
    const user = await h.factories.user();

    // Action
    const resolved = await resolveAndAdmitExternalAccount(
      { federatedAccountService, orgUserMembershipService },
      {
        ref: { aliasType: UserAliasType.OIDC, externalId: `subject-${user.username}`, orgId: org.id },
        expectedAliasId: null,
        email: user.username,
        firstName: "Ada",
        lastName: "Lovelace",
        mailboxTrust: false,
        newUser: { authMethods: [] },
        newAlias: { orgId: org.id },
        fillMissingName: true,
        skipWritesWhenStale: true
      },
      {
        orgId: org.id,
        status: OrgMembershipStatus.Invited,
        refuseInactive: true,
        seatCheck: null,
        inviteEmail: user.username
      }
    );

    // Assert
    expect(resolved).toMatchObject({ isNewUser: false, user: { id: user.id } });
    const memberships = await h.db(TableName.Membership).where({ scopeOrgId: org.id, actorUserId: user.id });
    expect(memberships).toEqual([expect.objectContaining({ status: OrgMembershipStatus.Invited })]);
  });
});
