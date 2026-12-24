import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import {
  signInAuditsOf,
  TResolveExternalAccountInput,
  UserAliasType
} from "@app/domains/platform/user-accounts/ce/module";
import { buildUserAccounts } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { crypto } from "@app/lib/crypto/cryptography";

import { resolveAndAdmitExternalAccount, TAccountAdmission } from "./account-admission";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

const EMAIL = "ada@corp.com";
const EXTERNAL_ID = "ada-subject";

const arrange = () => {
  const accessControl = buildAccessControl();
  const organizations = buildOrganizations(accessControl);
  const { organizationStore, orgPermissionService, orgUserMembershipService } = organizations;
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    organizationsService: organizations.organizationsService!
  });
  const org = actorOrg({ name: "Corp" });
  organizationStore.add(org);
  organizationStore.setDefaultMembershipRole(org.id, OrgMembershipRole.Member);

  const addMember = (userId: string, overrides: { status?: string; isActive?: boolean } = {}) =>
    accessControl.seed.membership({ scope: AccessScope.Organization, orgId: org.id, actor: { userId }, ...overrides });

  const orgMembership = (userId: string) =>
    [...accessControl.grantStore.rows.memberships.values()].find(
      (row) => row.scopeOrgId === org.id && row.actorUserId === userId && row.scope === AccessScope.Organization
    );

  const ssoInput = (overrides: Partial<TResolveExternalAccountInput> = {}): TResolveExternalAccountInput => ({
    ref: { aliasType: UserAliasType.OIDC, externalId: EXTERNAL_ID, orgId: org.id },
    expectedAliasId: null,
    email: EMAIL,
    firstName: "Ada",
    lastName: "Lovelace",
    mailboxTrust: false,
    newUser: { authMethods: [] },
    newAlias: { orgId: org.id },
    fillMissingName: true,
    skipWritesWhenStale: true,
    ...overrides
  });

  const invited = (overrides: Partial<TAccountAdmission> = {}): TAccountAdmission => ({
    orgId: org.id,
    status: OrgMembershipStatus.Invited,
    refuseInactive: true,
    seatCheck: UserAliasType.OIDC,
    inviteEmail: EMAIL,
    ...overrides
  });

  const admit = (input: TResolveExternalAccountInput, admission: TAccountAdmission | undefined) =>
    resolveAndAdmitExternalAccount(
      {
        federatedAccountService: accounts.federatedAccountService,
        orgUserMembershipService: orgUserMembershipService!
      },
      input,
      admission
    );

  const aliasedUser = ({ isEmailVerified = true, user = {} }: { isEmailVerified?: boolean; user?: object } = {}) => {
    const created = accounts.userStore.add({ username: EMAIL, email: EMAIL, ...user });
    const alias = accounts.userAliasStore.add(created.id, {
      aliasType: UserAliasType.OIDC,
      externalId: EXTERNAL_ID,
      orgId: org.id,
      emails: [EMAIL],
      isEmailVerified
    });
    return { user: created, alias };
  };

  return { ...accounts, organizationStore, org, addMember, orgMembership, ssoInput, invited, admit, aliasedUser };
};

describe("resolveAndAdmitExternalAccount", () => {
  test("should create the user and alias, then add the user to the org as invited", async () => {
    // Setup
    const accounts = arrange();

    // Action
    const resolved = await accounts.admit(accounts.ssoInput(), accounts.invited());

    // Assert
    expect(resolved).toMatchObject({ isNewUser: true, isStale: false, user: { username: EMAIL } });
    expect(accounts.orgMembership(resolved.user.id)).toMatchObject({
      status: OrgMembershipStatus.Invited,
      inviteEmail: EMAIL,
      isActive: true
    });
  });

  test("should refuse an inactive membership the aliased account holds, without writing to the account", async () => {
    // Setup
    const accounts = arrange();
    const { user, alias } = accounts.aliasedUser({ user: { firstName: null } });
    await accounts.addMember(user.id, { isActive: false });

    // Action
    const error = await accounts
      .admit(accounts.ssoInput({ expectedAliasId: alias.id }), accounts.invited())
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toEqual(new PermissionDeniedError({ message: "User organization membership is inactive" }));
    expect(accounts.userStore.row(user.id)?.firstName).toBeNull();
  });

  test("should not add the account of a stale alias to the org", async () => {
    // Setup
    const accounts = arrange();
    const { user, alias } = accounts.aliasedUser({ isEmailVerified: false });

    // Action
    const resolved = await accounts.admit(
      accounts.ssoInput({ email: "attacker@corp.com", expectedAliasId: alias.id }),
      accounts.invited()
    );

    // Assert
    expect(resolved).toMatchObject({ isStale: true, user: { id: user.id } });
    expect(accounts.orgMembership(user.id)).toBeUndefined();
  });

  test("should add the account of a stale alias when the caller writes to stale aliases", async () => {
    // Setup
    const accounts = arrange();
    const { user, alias } = accounts.aliasedUser({ isEmailVerified: false });

    // Action
    await accounts.admit(
      accounts.ssoInput({ email: "attacker@corp.com", expectedAliasId: alias.id, skipWritesWhenStale: false }),
      accounts.invited()
    );

    // Assert
    expect(accounts.orgMembership(user.id)).toMatchObject({ status: OrgMembershipStatus.Invited });
  });

  test("should resolve without adding a membership when there is no admission", async () => {
    // Setup
    const accounts = arrange();

    // Action
    const resolved = await accounts.admit(accounts.ssoInput(), undefined);

    // Assert
    expect(resolved.isNewUser).toBe(true);
    expect(accounts.orgMembership(resolved.user.id)).toBeUndefined();
  });

  test("should add a new member deactivated when the admission says so", async () => {
    // Setup
    const accounts = arrange();

    // Action
    const resolved = await accounts.admit(
      accounts.ssoInput(),
      accounts.invited({ refuseInactive: false, seatCheck: null, isActive: false })
    );

    // Assert
    expect(accounts.orgMembership(resolved.user.id)).toMatchObject({
      isActive: false,
      status: OrgMembershipStatus.Invited
    });
  });

  test("should carry the placeholder adoption's audit on an add that fails afterwards", async () => {
    // Setup
    const accounts = arrange();
    const placeholder = accounts.userStore.add({
      username: "ada-subject@corp.com",
      email: "ada-subject@corp.com",
      isAccepted: false,
      isEmailVerified: false
    });
    await accounts.addMember(placeholder.id, { status: OrgMembershipStatus.Invited });

    // Action
    const error = await accounts
      .admit(
        accounts.ssoInput({
          ref: { aliasType: UserAliasType.OIDC, externalId: "ada-subject@corp.com", orgId: accounts.org.id },
          adoptPlaceholder: { orgId: accounts.org.id, rootOrgId: accounts.org.rootOrgId }
        }),
        accounts.invited({ orgId: "missing-org" })
      )
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(Error);
    expect(signInAuditsOf(error).map(({ event }) => event.type)).toEqual([
      EventType.OIDC_PROVISIONED_PLACEHOLDER_ADOPTED
    ]);
    expect(accounts.userStore.row(placeholder.id)?.username).toBe(EMAIL);
  });
});
