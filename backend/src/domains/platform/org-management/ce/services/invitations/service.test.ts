import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  QuotaExceededError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionMemberActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  identityPrincipal,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { TokenType } from "@app/domains/platform/user-accounts/ce/module";
import {
  buildUserAccounts,
  TEST_AUTH_SECRET
} from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { SsoProvider } from "@app/lib/types";

import { InviteQuotaCache } from "../../data-access/invite-quota-cache";
import { InviteQuota } from "../../models/invite-quota";
import { TOidcEmailPolicy, TOrgSsoEnforcement, TOrgSsoMethods, TOrgSsoSettings } from "../dependencies";
import { InvitationService, TInvitationConfig } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/delay", () => ({ delay: async () => {} }));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

const SITE = "https://app.infisical.test";

const expectSignupLink = (link: string | undefined, query: string) => {
  const prefix = `${SITE}/signupinvite?token=`;
  expect(link?.startsWith(prefix)).toBe(true);
  expect(link?.endsWith(query)).toBe(true);
  expect(link?.length).toBeGreaterThan(prefix.length + query.length);
};

const TEST_INVITATION_CONFIG: TInvitationConfig = {
  siteUrl: SITE,
  isCloud: false,
  isSmtpConfigured: true,
  authSecret: TEST_AUTH_SECRET,
  signupTokenLifetime: "15m"
};

// An OIDC config refusing the emails of these "orgId:domain" pairs.
class FakeOidcEmailPolicy implements TOidcEmailPolicy {
  readonly refusedDomains = new Set<string>();

  async findEmailsRefusedByOidc(orgId: string, emails: string[]): Promise<string[]> {
    return emails.filter((email) => this.refusedDomains.has(`${orgId}:${email.split("@")[1]}`));
  }
}

const arrange = async ({
  invitations = {},
  authEnforced = false,
  bypassOrgAuthEnabled = false,
  emailLogin = true,
  newPrivilegeSystem = true
}: {
  invitations?: Partial<TInvitationConfig>;
  authEnforced?: boolean;
  bypassOrgAuthEnabled?: boolean;
  emailLogin?: boolean;
  newPrivilegeSystem?: boolean;
} = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const organizations = buildOrganizations({ ...accessControl, licenseService });
  const { organizationStore, orgPermissionService, orgMembershipService } = organizations;
  const keyStore = new InMemoryKeyStore();
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    organizationsService: organizations.organizationsService!,
    licenseService,
    keyStore,
    instanceConfigService: new FakeInstanceConfigService({
      settings: emailLogin ? {} : { enabledLoginMethods: ["google"] }
    })
  });
  const oidcEmailPolicy = new FakeOidcEmailPolicy();
  const ssoMethods = new Map<string, SsoProvider>();
  const orgSsoMethods: TOrgSsoMethods & { methods: Map<string, SsoProvider> } = {
    methods: ssoMethods,
    findOrgAuthMethods: async (orgIds) =>
      new Map(orgIds.flatMap((orgId) => (ssoMethods.has(orgId) ? [[orgId, ssoMethods.get(orgId)!]] : [])))
  };
  const ssoSettings = new Map<string, TOrgSsoEnforcement>();
  const orgSsoSettings: TOrgSsoSettings = {
    findSettings: async (orgId) =>
      ssoSettings.get(orgId) ??
      ((await organizationStore.find(orgId)) ? { isSsoEnforced: false, allowsAdminBypass: false } : null)
  };
  const service = new InvitationService(
    accounts.userService,
    accounts.inviteeAccountService,
    new InviteQuotaCache(keyStore),
    orgPermissionService,
    orgMembershipService!,
    accessControl.membershipService,
    organizations.organizationsService!,
    orgSsoMethods,
    orgSsoSettings,
    licenseService,
    accounts.instanceConfigService,
    accounts.emailDomainOwnership,
    oidcEmailPolicy,
    accounts.federatedAccountService,
    accounts.oneTimeTokenService,
    accounts.mailer,
    { ...TEST_INVITATION_CONFIG, ...invitations }
  );
  const root = actorOrg({
    name: "Corp",
    shouldUseNewPrivilegeSystem: newPrivilegeSystem,
    ssoPolicy: { authEnforced, bypassOrgAuthEnabled }
  });
  const subOrg = actorOrg({ name: "Team", rootOrgId: root.id, parentOrgId: root.id });
  organizationStore.add(root, "corp");
  ssoSettings.set(root.id, { isSsoEnforced: Boolean(authEnforced), allowsAdminBypass: Boolean(bypassOrgAuthEnabled) });
  organizationStore.add(subOrg, "team");
  organizationStore.setDefaultMembershipRole(root.id, OrgMembershipRole.Member);
  organizationStore.setDefaultMembershipRole(subOrg.id, OrgMembershipRole.Member);

  const inviter = accounts.userStore.add({ email: "admin@corp.com", username: "admin@corp.com", firstName: "Ada" });
  const addMember = (orgId: string, userId: string, role: string = OrgMembershipRole.Member, extra = {}) =>
    accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      roles: [{ role }],
      ...extra
    });
  await addMember(root.id, inviter.id, OrgMembershipRole.Admin, { status: OrgMembershipStatus.Accepted });
  await addMember(subOrg.id, inviter.id, OrgMembershipRole.Admin, { status: OrgMembershipStatus.Accepted });
  const principal = userPrincipal({ id: inviter.id });
  const memberOf = (orgId: string, userId: string) =>
    accessControl.membershipService.getMember({ scope: AccessScope.Organization, orgId }, Actor.user(userId));
  const userByEmail = (email: string) => accounts.userStore.findByUsername(email);
  const tokenOf = (link: string) => new URL(link).searchParams.get("token") as string;

  return {
    orgSsoMethods,
    ...accounts,
    ...accessControl,
    service,
    oidcEmailPolicy,
    organizationStore,
    licenseService,
    keyStore,
    root,
    subOrg,
    inviter,
    addMember,
    memberOf,
    userByEmail,
    tokenOf,
    inRoot: () => actorContext({ principal, org: root }),
    inSubOrg: () => actorContext({ principal, org: subOrg })
  };
};

describe("InvitationService.inviteToOrg", () => {
  test("should create an invited account, add it as invited and mail it a signup link", async () => {
    // Setup
    const { service, inRoot, root, userByEmail, memberOf, userStore, mailer } = await arrange();

    // Action
    const result = await service.inviteToOrg({ actor: inRoot(), usernames: ["Bob@Example.com"] });

    // Assert
    const bob = await userByEmail("bob@example.com");
    expect(bob).toMatchObject({ isAccepted: false, isEmailVerified: false });
    expect(await userStore.hasKeyRow(bob!.id)).toBe(true);
    const membership = await memberOf(root.id, bob!.id);
    expect(membership?.status).toBe(OrgMembershipStatus.Invited);
    expect(membership?.inviteEmail).toBe("bob@example.com");
    expect(membership?.roles.map((assignment) => assignment.role)).toEqual([OrgMembershipRole.Member]);
    expect(result).toEqual({ signUpTokens: [] });
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({
      template: SmtpTemplates.OrgInvite,
      subjectLine: "Infisical organization invitation",
      recipients: ["bob@example.com"],
      substitutions: { inviterFirstName: "Ada", inviterUsername: "admin@corp.com", organizationName: "Corp" }
    });
    expectSignupLink(
      (mailer.sent[0].substitutions as { callback_url: string }).callback_url,
      `&to=bob%40example.com&organization_id=${root.id}`
    );
  });

  test("should return the signup links unencoded when SMTP isn't configured", async () => {
    // Setup
    const { service, inRoot, root } = await arrange({ invitations: { isSmtpConfigured: false } });

    // Action
    const { signUpTokens } = await service.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });

    // Assert
    expect(signUpTokens?.map(({ email }) => email)).toEqual(["bob@example.com"]);
    expectSignupLink(signUpTokens?.[0].link, `&to=bob@example.com&organization_id=${root.id}`);
  });

  test("should invite an existing account in the given role and answer nothing once everyone is a member", async () => {
    // Setup
    const { service, inRoot, root, userStore, memberOf, mailer } = await arrange();
    const bob = userStore.add({ email: "bob@example.com", username: "bob@example.com", isAccepted: true });

    // Action
    await service.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"], role: OrgMembershipRole.Admin });
    const again = await service.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });

    // Assert
    const membership = await memberOf(root.id, bob.id);
    expect(membership?.roles.map((assignment) => assignment.role)).toEqual([OrgMembershipRole.Admin]);
    expect(again).toEqual({});
    expect(mailer.sent).toHaveLength(1);
  });

  test("should refuse disposable and invalid addresses before writing anything", async () => {
    // Setup
    const { service, inRoot, userByEmail } = await arrange();

    // Action
    const disposable = service.inviteToOrg({ actor: inRoot(), usernames: ["bob@mailinator.com"] });
    const invalid = service.inviteToOrg({ actor: inRoot(), usernames: ["not-an-email"] });

    // Assert
    await expect(disposable).rejects.toThrow(new RuleViolationError({ message: "Disposable emails are not allowed" }));
    await expect(invalid).rejects.toThrow(new RuleViolationError({ message: "Invalid emails: not-an-email" }));
    expect(await userByEmail("not-an-email")).toBeNull();
  });

  test("should refuse more than ten new members at once in a root org", async () => {
    // Setup
    const { service, inRoot } = await arrange();
    const usernames = Array.from({ length: 11 }, (_, index) => `user${index}@example.com`);

    // Action
    const invite = service.inviteToOrg({ actor: inRoot(), usernames });

    // Assert
    await expect(invite).rejects.toMatchObject({
      constructor: RuleViolationError,
      name: "InviteUser",
      message: "You can invite up to 10 new members at a time."
    });
  });

  test("should refuse an address outside the verified domains of an org enforcing SSO", async () => {
    // Setup
    const { service, inRoot, root, emailDomainOwnership } = await arrange({ authEnforced: true });
    emailDomainOwnership.own(root.id, "corp.com");

    // Action
    const invite = service.inviteToOrg({ actor: inRoot(), usernames: ["bob@corp.com", "eve@elsewhere.com"] });

    // Assert
    await expect(invite).rejects.toMatchObject({
      constructor: PermissionDeniedError,
      name: "InviteUser",
      message:
        "Failed to invite user(s) eve@elsewhere.com due to org-level auth being enforced. Only users with a verified organization email domain can be invited."
    });
  });

  test("should refuse an address the org's OIDC config doesn't allow", async () => {
    // Setup
    const { service, inRoot, root, emailDomainOwnership, oidcEmailPolicy } = await arrange({ authEnforced: true });
    emailDomainOwnership.own(root.id, "corp.com");
    oidcEmailPolicy.refusedDomains.add(`${root.id}:corp.com`);

    // Action
    const invite = service.inviteToOrg({ actor: inRoot(), usernames: ["bob@corp.com"] });

    // Assert
    await expect(invite).rejects.toMatchObject({
      constructor: PermissionDeniedError,
      name: "InviteUser",
      message: "Failed to invite user(s) bob@corp.com due to the organization's OIDC allowed email domain restrictions."
    });
  });

  test("should send invitees of an org enforcing LDAP to its LDAP login form", async () => {
    // Setup
    const { service, inRoot, root, emailDomainOwnership, orgSsoMethods } = await arrange({
      authEnforced: true,
      invitations: { isSmtpConfigured: false }
    });
    emailDomainOwnership.own(root.id, "corp.com");
    orgSsoMethods.methods.set(root.id, SsoProvider.Ldap);

    // Action
    const { signUpTokens } = await service.inviteToOrg({ actor: inRoot(), usernames: ["bob@corp.com"] });

    // Assert
    expect(signUpTokens).toEqual([{ email: "bob@corp.com", link: `${SITE}/login/ldap?organizationSlug=corp` }]);
  });

  test("should mail the SSO login link of an org enforcing SSO, and return it without SMTP", async () => {
    // Setup
    const { service, inRoot, root, emailDomainOwnership, orgSsoMethods, mailer } = await arrange({
      authEnforced: true,
      invitations: { isSmtpConfigured: false }
    });
    emailDomainOwnership.own(root.id, "corp.com");
    orgSsoMethods.methods.set(root.id, SsoProvider.Oidc);

    // Action
    const { signUpTokens } = await service.inviteToOrg({ actor: inRoot(), usernames: ["bob@corp.com"] });

    // Assert
    const link = `${SITE}/api/v1/sso/oidc/login?orgSlug=corp`;
    expect(signUpTokens).toEqual([{ email: "bob@corp.com", link }]);
    expect((mailer.sent[0].substitutions as { callback_url: string }).callback_url).toBe(link);
  });

  test("should add sub-org members as accepted and tell only those who accepted the root org", async () => {
    // Setup
    const { service, inSubOrg, subOrg, root, userStore, addMember, memberOf, mailer } = await arrange();
    const joined = userStore.add({ email: "joined@example.com", username: "joined@example.com", isAccepted: true });
    const pending = userStore.add({ email: "pending@example.com", username: "pending@example.com" });
    await addMember(root.id, joined.id, OrgMembershipRole.Member, { status: OrgMembershipStatus.Accepted });
    await addMember(root.id, pending.id, OrgMembershipRole.Member, { status: OrgMembershipStatus.Invited });

    // Action
    await service.inviteToOrg({ actor: inSubOrg(), usernames: ["joined@example.com", "pending@example.com"] });

    // Assert
    expect((await memberOf(subOrg.id, joined.id))?.status).toBe(OrgMembershipStatus.Accepted);
    expect((await memberOf(subOrg.id, pending.id))?.status).toBe(OrgMembershipStatus.Accepted);
    expect(mailer.sent).toEqual([
      {
        template: SmtpTemplates.SubOrgInvite,
        subjectLine: "Infisical sub-organization invitation",
        recipients: ["joined@example.com"],
        substitutions: { subOrganizationName: "team", callback_url: `${SITE}/organizations/${subOrg.id}/projects` }
      }
    ]);
  });

  test("should add members as accepted and mail nothing when email login is disabled", async () => {
    // Setup
    const { service, inRoot, root, userByEmail, memberOf, mailer } = await arrange({ emailLogin: false });

    // Action
    await service.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });

    // Assert
    const bob = await userByEmail("bob@example.com");
    const membership = await memberOf(root.id, bob!.id);
    expect(membership?.status).toBe(OrgMembershipStatus.Accepted);
    expect(membership?.inviteEmail).toBeNull();
    expect(mailer.sent).toHaveLength(0);
  });

  test("should name the platform identity as the inviter of an identity's invitation", async () => {
    // Setup
    const { service, root, seed, mailer } = await arrange();
    const identityId = randomUUID();
    await seed.membership({
      scope: AccessScope.Organization,
      orgId: root.id,
      actor: { identityId },
      roles: [{ role: OrgMembershipRole.Admin }]
    });

    // Action
    await service.inviteToOrg({
      actor: actorContext({ principal: identityPrincipal({ id: identityId }), org: root }),
      usernames: ["bob@example.com"]
    });

    // Assert
    expect(mailer.sent[0].substitutions).toMatchObject({
      inviterFirstName: "Platform Identity",
      inviterUsername: "identity"
    });
  });

  test("should count a free cloud org's invitations and refuse past the daily quota", async () => {
    // Setup
    const { service, inRoot, root, keyStore } = await arrange({ invitations: { isCloud: true } });
    const key = KeyStorePrefixes.OrgInviteDailyCount(root.id, InviteQuota.today(root.id).day);
    await keyStore.setItemWithExpiry(key, 60, String(InviteQuota.dailyLimit));

    // Action
    const invite = service.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });

    // Assert
    await expect(invite).rejects.toThrow(QuotaExceededError);
    await expect(invite).rejects.toThrow(
      "Organizations on the free plan can send up to 50 invitations per day, and this organization has sent all of today's. Try again after 00:00 UTC, or upgrade your plan to remove the limit."
    );
  });

  test("should give the reservation back when Organizations refuses the members", async () => {
    // Setup
    const { service, inRoot, root, keyStore, licenseService } = await arrange({ invitations: { isCloud: true } });
    licenseService.setPlan(root.id, { identityLimit: 1 });
    const key = KeyStorePrefixes.OrgInviteDailyCount(root.id, InviteQuota.today(root.id).day);

    // Action
    const invite = service.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com", "eve@example.com"] });

    // Assert
    await expect(invite).rejects.toMatchObject({ constructor: RuleViolationError, name: "InviteUser" });
    expect(Number(await keyStore.getItemPrimary(key)) || 0).toBe(0);
  });

  test("should count a reservation for what it added only", async () => {
    // Setup
    const { service, inRoot, root, keyStore } = await arrange({ invitations: { isCloud: true } });
    const key = KeyStorePrefixes.OrgInviteDailyCount(root.id, InviteQuota.today(root.id).day);

    // Action
    await service.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com", "eve@example.com"] });

    // Assert
    expect(Number(await keyStore.getItemPrimary(key))).toBe(2);
  });
});

describe("InvitationService.resendInvitation", () => {
  const invited = async (options: Parameters<typeof arrange>[0] = {}) => {
    const fixture = await arrange({ ...options, invitations: { isSmtpConfigured: false, ...options.invitations } });
    await fixture.service.inviteToOrg({ actor: fixture.inRoot(), usernames: ["bob@example.com"] });
    const bob = await fixture.userByEmail("bob@example.com");
    const membership = await fixture.memberOf(fixture.root.id, bob!.id);
    return { ...fixture, bob: bob!, membershipId: membership!.id };
  };

  test("should refuse a membership of another org or one already accepted", async () => {
    // Setup
    const { service, inRoot, root, inviter, memberOf } = await invited();
    const accepted = await memberOf(root.id, inviter.id);

    // Action
    const missing = service.resendInvitation({ actor: inRoot(), orgId: root.id, membershipId: randomUUID() });
    const done = service.resendInvitation({ actor: inRoot(), orgId: root.id, membershipId: accepted!.id });

    // Assert
    await expect(missing).rejects.toThrow(EntityNotFoundError);
    await expect(done).rejects.toThrow(new RuleViolationError({ message: "Organization invitation already accepted" }));
  });

  test("should return a fresh signup link without SMTP", async () => {
    // Setup
    const { service, inRoot, root, membershipId } = await invited();

    // Action
    const { signupToken } = await service.resendInvitation({ actor: inRoot(), orgId: root.id, membershipId });

    // Assert
    expect(signupToken?.email).toBe("bob@example.com");
    expectSignupLink(signupToken?.link?.split("&organization_id=")[0], "&to=bob@example.com");
  });

  test("should mail the invitation and stamp the reminder with SMTP", async () => {
    // Setup
    const { service, inRoot, root, membershipId, mailer, memberOf, bob } = await invited({
      invitations: { isSmtpConfigured: true }
    });
    mailer.sent = [];

    // Action
    const result = await service.resendInvitation({ actor: inRoot(), orgId: root.id, membershipId });

    // Assert
    expect(result).toEqual({ signupToken: undefined });
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0].recipients).toEqual(["bob@example.com"]);
    expect((await memberOf(root.id, bob.id))?.toJSON().lastInvitedAt).toBeTruthy();
  });

  test("should refuse to resend to a non-admin when email login is disabled", async () => {
    // Setup
    const fixture = await arrange({ emailLogin: false, invitations: { isSmtpConfigured: false } });
    const bob = fixture.userStore.add({ email: "bob@example.com", username: "bob@example.com" });
    const membership = await fixture.addMember(fixture.root.id, bob.id, OrgMembershipRole.Member, {
      status: OrgMembershipStatus.Invited,
      inviteEmail: "bob@example.com"
    });

    // Action
    const resend = fixture.service.resendInvitation({
      actor: fixture.inRoot(),
      orgId: fixture.root.id,
      membershipId: membership.id
    });

    // Assert
    await expect(resend).rejects.toThrow(
      "Failed to resend the invitation because email login is disabled on this instance. The invitee can join by signing in with one of the enabled login methods."
    );
  });
});

describe("InvitationService.resendInvitation privilege boundary", () => {
  const arrangeResend = async ({
    newPrivilegeSystem = true,
    actorActions,
    actorRole,
    inviteeRole = OrgMembershipRole.Admin,
    emailLogin = true
  }: {
    newPrivilegeSystem?: boolean;
    actorActions?: OrgPermissionMemberActions[];
    actorRole?: string;
    inviteeRole?: string;
    emailLogin?: boolean;
  }) => {
    const fixture = await arrange({ newPrivilegeSystem, emailLogin, invitations: { isSmtpConfigured: false } });
    const { root, userStore, addMember, seed } = fixture;
    const actorUser = userStore.add({ email: "actor@corp.com", username: "actor@corp.com" });
    if (actorActions) {
      const role = await seed.role({
        owner: { orgId: root.id },
        slug: "inviter",
        permissions: packRules([{ action: actorActions, subject: OrgPermissionSubjects.Member }])
      });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: root.id,
        actor: { userId: actorUser.id },
        roles: [{ role: OrgMembershipRole.Custom, customRoleId: role.id }]
      });
    } else {
      await addMember(root.id, actorUser.id, actorRole ?? OrgMembershipRole.Admin);
    }
    const invitee = userStore.add({ email: "invitee@corp.com", username: "invitee@corp.com", isAccepted: false });
    const membership = await addMember(root.id, invitee.id, inviteeRole, {
      status: OrgMembershipStatus.Invited,
      inviteEmail: "invitee@corp.com"
    });
    const resend = () =>
      fixture.service.resendInvitation({
        actor: actorContext({ principal: userPrincipal({ id: actorUser.id }), org: root }),
        orgId: root.id,
        membershipId: membership.id
      });
    return { ...fixture, resend };
  };

  const createAndGrant = [
    OrgPermissionMemberActions.Read,
    OrgPermissionMemberActions.Create,
    OrgPermissionMemberActions.GrantPrivileges
  ];

  test("should let an actor holding member:grant-privileges resend an admin's invitation on the new system", async () => {
    // Setup
    const { resend } = await arrangeResend({ actorActions: createAndGrant });

    // Action
    const { signupToken } = await resend();

    // Assert
    expect(signupToken?.email).toBe("invitee@corp.com");
  });

  test("should refuse an actor holding only member:create to resend an admin's invitation", async () => {
    // Setup
    const { resend } = await arrangeResend({
      actorActions: [OrgPermissionMemberActions.Read, OrgPermissionMemberActions.Create]
    });

    // Action
    const result = resend();

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    await expect(result).rejects.toThrow("Failed to resend the invitation of this org member");
  });

  test("should let an actor at least as privileged as the invitee resend on the legacy system", async () => {
    // Setup
    const { resend } = await arrangeResend({ newPrivilegeSystem: false, actorRole: OrgMembershipRole.Admin });

    // Action
    const { signupToken } = await resend();

    // Assert
    expect(signupToken?.link).toContain("/signupinvite?token=");
  });

  test("should need no grant to resend a No Access invitation", async () => {
    // Setup
    const { resend } = await arrangeResend({
      actorActions: [OrgPermissionMemberActions.Read, OrgPermissionMemberActions.Create],
      inviteeRole: OrgMembershipRole.NoAccess
    });

    // Action
    const { signupToken } = await resend();

    // Assert
    expect(signupToken?.email).toBe("invitee@corp.com");
  });

  test("should still resend an admin's invitation with email login disabled", async () => {
    // Setup
    const { resend } = await arrangeResend({ emailLogin: false });

    // Action
    const { signupToken } = await resend();

    // Assert
    expect(signupToken?.email).toBe("invitee@corp.com");
  });

  test("should accept an earlier link with email login disabled but issue no signup token", async () => {
    // Setup
    const { service, root, userStore, addMember, oneTimeTokenService, userByEmail } = await arrange({
      emailLogin: false
    });
    const invitee = userStore.add({ email: "invitee@corp.com", username: "invitee@corp.com", isAccepted: false });
    await addMember(root.id, invitee.id, OrgMembershipRole.Member, {
      status: OrgMembershipStatus.Invited,
      inviteEmail: "invitee@corp.com"
    });
    const code = await oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_ORG_INVITATION,
      userId: invitee.id,
      orgId: root.id
    });

    // Action
    const result = await service.verifyInvitation({ orgId: root.id, email: "invitee@corp.com", code });

    // Assert
    expect(result).toEqual({ organizationName: "Corp" });
    expect((await userByEmail("invitee@corp.com"))?.isEmailVerified).toBe(true);
  });
});

describe("InvitationService free plan invitations", () => {
  test("should not count invitations of a paid org or of a self-hosted instance", async () => {
    // Setup
    const paid = await arrange({ invitations: { isCloud: true } });
    paid.licenseService.setPlan(paid.root.id, { slug: "pro" });
    const selfHosted = await arrange({ invitations: { isCloud: false } });
    const keyOf = (fixture: typeof paid) =>
      KeyStorePrefixes.OrgInviteDailyCount(fixture.root.id, InviteQuota.today(fixture.root.id).day);

    // Action
    await paid.service.inviteToOrg({ actor: paid.inRoot(), usernames: ["bob@example.com"] });
    await selfHosted.service.inviteToOrg({ actor: selfHosted.inRoot(), usernames: ["bob@example.com"] });

    // Assert
    expect(await paid.keyStore.getItemPrimary(keyOf(paid))).toBeNull();
    expect(await selfHosted.keyStore.getItemPrimary(keyOf(selfHosted))).toBeNull();
  });

  test("should count a mailed resend against the day's quota and give it back when the mail fails", async () => {
    // Setup
    const { service, inRoot, root, keyStore, userByEmail, memberOf, mailer } = await arrange({
      invitations: { isCloud: true }
    });
    await service.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });
    const bob = await userByEmail("bob@example.com");
    const membership = await memberOf(root.id, bob!.id);
    const key = KeyStorePrefixes.OrgInviteDailyCount(root.id, InviteQuota.today(root.id).day);

    // Action
    await service.resendInvitation({ actor: inRoot(), orgId: root.id, membershipId: membership!.id });
    const afterResend = Number(await keyStore.getItemPrimary(key));
    mailer.failWith = new Error("smtp down");
    const failed = service.resendInvitation({ actor: inRoot(), orgId: root.id, membershipId: membership!.id });

    // Assert
    expect(afterResend).toBe(2);
    await expect(failed).rejects.toThrow("smtp down");
    expect(Number(await keyStore.getItemPrimary(key))).toBe(2);
  });
});

describe("InvitationService.resendInvitationAsServerAdmin", () => {
  test("should mail a fresh link with no quota and answer the membership row", async () => {
    // Setup
    const { service, inRoot, root, inviter, userByEmail, memberOf, mailer } = await arrange();
    await service.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });
    const bob = await userByEmail("bob@example.com");
    const membership = await memberOf(root.id, bob!.id);
    mailer.sent = [];

    // Action
    const resent = await service.resendInvitationAsServerAdmin({
      orgId: root.id,
      membershipId: membership!.id,
      adminUserId: inviter.id
    });

    // Assert
    expect(resent).toMatchObject({ id: membership!.id, orgId: root.id, role: "", inviteEmail: "bob@example.com" });
    expect(resent).not.toHaveProperty("roles");
    expect(mailer.sent[0]).toMatchObject({
      template: SmtpTemplates.OrgInvite,
      recipients: ["bob@example.com"],
      substitutions: { inviterFirstName: "Ada", organizationName: "Corp" }
    });
  });

  test("should refuse an unknown or accepted membership", async () => {
    // Setup
    const { service, root, inviter, memberOf } = await arrange();
    const accepted = await memberOf(root.id, inviter.id);

    // Action
    const missing = service.resendInvitationAsServerAdmin({
      orgId: root.id,
      membershipId: randomUUID(),
      adminUserId: inviter.id
    });
    const done = service.resendInvitationAsServerAdmin({
      orgId: root.id,
      membershipId: accepted!.id,
      adminUserId: inviter.id
    });

    // Assert
    await expect(missing).rejects.toMatchObject({
      constructor: EntityNotFoundError,
      name: "Organization Membership",
      message: "Organization membership not found"
    });
    await expect(done).rejects.toThrow("This user has already accepted their invitation.");
  });
});

describe("InvitationService.verifyInvitation", () => {
  const withLink = async () => {
    const fixture = await arrange({ invitations: { isSmtpConfigured: false } });
    const { signUpTokens } = await fixture.service.inviteToOrg({
      actor: fixture.inRoot(),
      usernames: ["bob@example.com"]
    });
    return { ...fixture, code: fixture.tokenOf(signUpTokens![0].link) };
  };

  test("should spend the code, verify the email and issue a signup token for this org", async () => {
    // Setup
    const { service, root, code, userByEmail } = await withLink();

    // Action
    const result = await service.verifyInvitation({ orgId: root.id, email: "bob@example.com", code });

    // Assert
    const bob = await userByEmail("bob@example.com");
    expect(bob?.isEmailVerified).toBe(true);
    expect(result.organizationName).toBe("Corp");
    expect(crypto.jwt().verify(result.token as string, TEST_AUTH_SECRET)).toMatchObject({
      authTokenType: AuthTokenType.SIGNUP_TOKEN,
      userId: bob!.id,
      organizationId: root.id
    });
    await expect(service.verifyInvitation({ orgId: root.id, email: "bob@example.com", code })).rejects.toThrow();
  });

  test("should issue no token to an account that finished signing up", async () => {
    // Setup
    const { service, root, code, userStore, userByEmail } = await withLink();
    const bob = await userByEmail("bob@example.com");
    userStore.add({ ...userStore.row(bob!.id), isAccepted: true });

    // Action
    const result = await service.verifyInvitation({ orgId: root.id, email: "bob@example.com", code });

    // Assert
    expect(result).toEqual({ organizationName: "Corp" });
  });

  test("should issue a token in an org enforcing SSO only to an admin it lets bypass", async () => {
    // Setup
    const { service, root, userStore, addMember, oneTimeTokenService } = await arrange({
      authEnforced: true,
      bypassOrgAuthEnabled: true
    });
    const invite = async (email: string, role: string) => {
      const user = userStore.add({ email, username: email, isAccepted: false });
      await addMember(root.id, user.id, role, { status: OrgMembershipStatus.Invited, inviteEmail: email });
      return oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_ORG_INVITATION, userId: user.id, orgId: root.id });
    };
    const memberCode = await invite("bob@example.com", OrgMembershipRole.Member);
    const adminCode = await invite("eve@example.com", OrgMembershipRole.Admin);

    // Action
    const asMember = await service.verifyInvitation({ orgId: root.id, email: "bob@example.com", code: memberCode });
    const asAdmin = await service.verifyInvitation({ orgId: root.id, email: "eve@example.com", code: adminCode });

    // Assert
    expect(asMember.token).toBeUndefined();
    expect(asAdmin.token).toBeDefined();
  });

  test("should refuse an unknown user, a member and an address with no invitation", async () => {
    // Setup
    const { service, root, inviter, userStore } = await arrange();
    userStore.add({ email: "carol@example.com", username: "carol@example.com" });

    // Action
    const unknown = service.verifyInvitation({ orgId: root.id, email: "nobody@example.com", code: "x" });
    const member = service.verifyInvitation({ orgId: root.id, email: inviter.username, code: "x" });
    const none = service.verifyInvitation({ orgId: root.id, email: "carol@example.com", code: "x" });

    // Assert
    await expect(unknown).rejects.toThrow(new EntityNotFoundError({ message: "User not found" }));
    await expect(member).rejects.toThrow(
      new RuleViolationError({ message: "User is already a member of this organization" })
    );
    await expect(none).rejects.toThrow(new EntityNotFoundError({ message: "No pending invitation found" }));
  });
});

describe("InvitationService.notifyInvitedUsers", () => {
  test("should remind invitations a week old and stamp only those mailed", async () => {
    // Setup
    const { service, root, userStore, addMember, memberOf, mailer } = await arrange();
    const weekOld = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const bob = userStore.add({ email: "bob@example.com", username: "bob@example.com" });
    const fresh = userStore.add({ email: "fresh@example.com", username: "fresh@example.com" });
    await addMember(root.id, bob.id, OrgMembershipRole.Member, {
      status: OrgMembershipStatus.Invited,
      inviteEmail: "bob@example.com",
      createdAt: weekOld
    });
    await addMember(root.id, fresh.id, OrgMembershipRole.Member, {
      status: OrgMembershipStatus.Invited,
      inviteEmail: "fresh@example.com"
    });

    // Action
    await service.notifyInvitedUsers();

    // Assert
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({
      subjectLine: "Reminder: You have been invited to Corp on Infisical",
      recipients: ["bob@example.com"],
      substitutions: { organizationName: "Corp" }
    });
    expect((await memberOf(root.id, bob.id))?.toJSON().lastInvitedAt).toBeTruthy();
    expect((await memberOf(root.id, fresh.id))?.toJSON().lastInvitedAt).toBeFalsy();
  });

  test("should not stamp an invitation whose reminder failed to send", async () => {
    // Setup
    const { service, root, userStore, addMember, memberOf, mailer } = await arrange();
    const bob = userStore.add({ email: "bob@example.com", username: "bob@example.com" });
    await addMember(root.id, bob.id, OrgMembershipRole.Member, {
      status: OrgMembershipStatus.Invited,
      inviteEmail: "bob@example.com",
      createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    });
    mailer.failWith = new Error("smtp down");

    // Action
    await service.notifyInvitedUsers();

    // Assert
    expect((await memberOf(root.id, bob.id))?.toJSON().lastInvitedAt).toBeFalsy();
  });
});
