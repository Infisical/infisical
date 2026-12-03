import { OrgMembershipStatus, TableName } from "@app/db/schemas";
import { StateConflictError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { crypto } from "@app/lib/crypto/cryptography";

import { UserAliasType } from "../../models/user-alias";
import { buildUserAccountsModule } from "../../testing/user-accounts-module";
import { TResolveExternalAccountInput } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const CONCURRENT_SIGN_INS = 5;

describe("FederatedAccountService on Postgres", () => {
  const h = setupIntegration();

  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
  });

  afterAll(() => {
    delete process.env.FIPS_ENABLED;
  });

  const firstSignIn = (orgId: string, email: string): TResolveExternalAccountInput => ({
    ref: { aliasType: UserAliasType.OIDC, externalId: `subject-${email}`, orgId },
    expectedAliasId: null,
    email,
    firstName: "Ada",
    lastName: "Lovelace",
    mailboxTrust: false,
    newUser: { authMethods: [] },
    newAlias: { orgId },
    fillMissingName: true,
    admission: {
      orgId,
      status: OrgMembershipStatus.Invited,
      refuseInactive: true,
      seatCheck: null,
      inviteEmail: email
    },
    skipWritesWhenStale: true
  });

  const outcomesOf = (settled: PromiseSettledResult<unknown>[]) => ({
    fulfilled: settled.filter((outcome) => outcome.status === "fulfilled"),
    rejected: settled.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason as unknown] : []))
  });

  test("should create one alias for concurrent first sign-ins to an existing account, refusing the rest", async () => {
    // Setup
    const { federatedAccountService } = buildUserAccountsModule(h.db);
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const input = firstSignIn(org.id, user.username);

    // Action
    const { fulfilled, rejected } = outcomesOf(
      await Promise.allSettled(
        Array.from({ length: CONCURRENT_SIGN_INS }, () => federatedAccountService.resolveExternalAccount(input))
      )
    );

    // Assert
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(CONCURRENT_SIGN_INS - 1);
    rejected.forEach((reason) => expect(reason).toBeInstanceOf(StateConflictError));
    const aliases = await h.db(TableName.UserAliases).where({ externalId: input.ref.externalId });
    expect(aliases).toEqual([expect.objectContaining({ userId: user.id, orgId: org.id })]);
  });

  test("should create one account and alias for concurrent first sign-ins of a new person", async () => {
    // Setup
    const { federatedAccountService } = buildUserAccountsModule(h.db);
    const org = await h.factories.organization();
    const input = firstSignIn(org.id, "first-sign-in@corp.com");

    // Action
    const { fulfilled, rejected } = outcomesOf(
      await Promise.allSettled(
        Array.from({ length: CONCURRENT_SIGN_INS }, () => federatedAccountService.resolveExternalAccount(input))
      )
    );

    // Assert
    expect(fulfilled).toHaveLength(1);
    rejected.forEach((reason) => expect(reason).toBeInstanceOf(StateConflictError));
    expect(await h.db(TableName.Users).where({ username: "first-sign-in@corp.com" })).toHaveLength(1);
    expect(await h.db(TableName.UserAliases).where({ externalId: input.ref.externalId })).toHaveLength(1);
  });

  test("should admit the account a resolved sign-in names to the org once", async () => {
    // Setup
    const { federatedAccountService } = buildUserAccountsModule(h.db);
    const org = await h.factories.organization();
    const user = await h.factories.user();

    // Action
    const resolved = await federatedAccountService.resolveExternalAccount(firstSignIn(org.id, user.username));

    // Assert
    expect(resolved).toMatchObject({ isNewUser: false, user: { id: user.id } });
    const memberships = await h.db(TableName.Membership).where({ scopeOrgId: org.id, actorUserId: user.id });
    expect(memberships).toEqual([expect.objectContaining({ status: OrgMembershipStatus.Invited })]);
  });
});
