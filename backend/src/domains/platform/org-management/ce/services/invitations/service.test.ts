import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { PermissionDeniedError, QuotaExceededError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { actorContext, identityPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { crypto } from "@app/lib/crypto/cryptography";
import { SsoProvider } from "@app/lib/types";

import { InviteQuota } from "../../models/invite-quota";
import { buildInvitations, expectSignupLink, TEST_SITE_URL } from "../../testing/build-invitations";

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

describe("InvitationService.inviteToOrg", () => {
  test("should create an invited account, add it as invited and mail it a signup link", async () => {
    // Setup
    const { invitationService, inRoot, root, userByEmail, memberOf, userStore, mailer } = await buildInvitations();

    // Action
    const result = await invitationService.inviteToOrg({ actor: inRoot(), usernames: ["Bob@Example.com"] });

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
    const { invitationService, inRoot, root } = await buildInvitations({ invitations: { isSmtpConfigured: false } });

    // Action
    const { signUpTokens } = await invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });

    // Assert
    expect(signUpTokens?.map(({ email }) => email)).toEqual(["bob@example.com"]);
    expectSignupLink(signUpTokens?.[0].link, `&to=bob@example.com&organization_id=${root.id}`);
  });

  test("should invite an existing account in the given role and answer nothing once everyone is a member", async () => {
    // Setup
    const { invitationService, inRoot, root, userStore, memberOf, mailer } = await buildInvitations();
    const bob = userStore.add({ email: "bob@example.com", username: "bob@example.com", isAccepted: true });

    // Action
    await invitationService.inviteToOrg({
      actor: inRoot(),
      usernames: ["bob@example.com"],
      role: OrgMembershipRole.Admin
    });
    const again = await invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });

    // Assert
    const membership = await memberOf(root.id, bob.id);
    expect(membership?.roles.map((assignment) => assignment.role)).toEqual([OrgMembershipRole.Admin]);
    expect(again).toEqual({});
    expect(mailer.sent).toHaveLength(1);
  });

  test("should refuse disposable and invalid addresses before writing anything", async () => {
    // Setup
    const { invitationService, inRoot, userByEmail } = await buildInvitations();

    // Action
    const disposable = invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@mailinator.com"] });
    const invalid = invitationService.inviteToOrg({ actor: inRoot(), usernames: ["not-an-email"] });

    // Assert
    await expect(disposable).rejects.toThrow(new RuleViolationError({ message: "Disposable emails are not allowed" }));
    await expect(invalid).rejects.toThrow(new RuleViolationError({ message: "Invalid emails: not-an-email" }));
    expect(await userByEmail("not-an-email")).toBeNull();
  });

  test("should refuse more than ten new members at once in a root org", async () => {
    // Setup
    const { invitationService, inRoot } = await buildInvitations();
    const usernames = Array.from({ length: 11 }, (_, index) => `user${index}@example.com`);

    // Action
    const invite = invitationService.inviteToOrg({ actor: inRoot(), usernames });

    // Assert
    await expect(invite).rejects.toMatchObject({
      constructor: RuleViolationError,
      name: "InviteUser",
      message: "You can invite up to 10 new members at a time."
    });
  });

  test("should refuse an address outside the verified domains of an org enforcing SSO", async () => {
    // Setup
    const { invitationService, inRoot, root, emailDomainOwnership } = await buildInvitations({ authEnforced: true });
    emailDomainOwnership.own(root.id, "corp.com");

    // Action
    const invite = invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@corp.com", "eve@elsewhere.com"] });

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
    const { invitationService, inRoot, root, emailDomainOwnership, oidcEmailPolicy } = await buildInvitations({
      authEnforced: true
    });
    emailDomainOwnership.own(root.id, "corp.com");
    oidcEmailPolicy.refusedDomains.add(`${root.id}:corp.com`);

    // Action
    const invite = invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@corp.com"] });

    // Assert
    await expect(invite).rejects.toMatchObject({
      constructor: PermissionDeniedError,
      name: "InviteUser",
      message: "Failed to invite user(s) bob@corp.com due to the organization's OIDC allowed email domain restrictions."
    });
  });

  test("should send invitees of an org enforcing LDAP to its LDAP login form", async () => {
    // Setup
    const { invitationService, inRoot, root, emailDomainOwnership, orgSsoMethods } = await buildInvitations({
      authEnforced: true,
      invitations: { isSmtpConfigured: false }
    });
    emailDomainOwnership.own(root.id, "corp.com");
    orgSsoMethods.methods.set(root.id, SsoProvider.Ldap);

    // Action
    const { signUpTokens } = await invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@corp.com"] });

    // Assert
    expect(signUpTokens).toEqual([
      { email: "bob@corp.com", link: `${TEST_SITE_URL}/login/ldap?organizationSlug=corp` }
    ]);
  });

  test("should mail the SSO login link of an org enforcing SSO, and return it without SMTP", async () => {
    // Setup
    const { invitationService, inRoot, root, emailDomainOwnership, orgSsoMethods, mailer } = await buildInvitations({
      authEnforced: true,
      invitations: { isSmtpConfigured: false }
    });
    emailDomainOwnership.own(root.id, "corp.com");
    orgSsoMethods.methods.set(root.id, SsoProvider.Oidc);

    // Action
    const { signUpTokens } = await invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@corp.com"] });

    // Assert
    const link = `${TEST_SITE_URL}/api/v1/sso/oidc/login?orgSlug=corp`;
    expect(signUpTokens).toEqual([{ email: "bob@corp.com", link }]);
    expect((mailer.sent[0].substitutions as { callback_url: string }).callback_url).toBe(link);
  });

  test("should add sub-org members as accepted and tell only those who accepted the root org", async () => {
    // Setup
    const { invitationService, inSubOrg, subOrg, root, userStore, addMember, memberOf, mailer } =
      await buildInvitations();
    const joined = userStore.add({ email: "joined@example.com", username: "joined@example.com", isAccepted: true });
    const pending = userStore.add({ email: "pending@example.com", username: "pending@example.com" });
    await addMember(root.id, joined.id, OrgMembershipRole.Member, { status: OrgMembershipStatus.Accepted });
    await addMember(root.id, pending.id, OrgMembershipRole.Member, { status: OrgMembershipStatus.Invited });

    // Action
    await invitationService.inviteToOrg({
      actor: inSubOrg(),
      usernames: ["joined@example.com", "pending@example.com"]
    });

    // Assert
    expect((await memberOf(subOrg.id, joined.id))?.status).toBe(OrgMembershipStatus.Accepted);
    expect((await memberOf(subOrg.id, pending.id))?.status).toBe(OrgMembershipStatus.Accepted);
    expect(mailer.sent).toEqual([
      {
        template: SmtpTemplates.SubOrgInvite,
        subjectLine: "Infisical sub-organization invitation",
        recipients: ["joined@example.com"],
        substitutions: {
          subOrganizationName: "team",
          callback_url: `${TEST_SITE_URL}/organizations/${subOrg.id}/projects`
        }
      }
    ]);
  });

  test("should add members as accepted and mail nothing when email login is disabled", async () => {
    // Setup
    const { invitationService, inRoot, root, userByEmail, memberOf, mailer } = await buildInvitations({
      emailLogin: false
    });

    // Action
    await invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });

    // Assert
    const bob = await userByEmail("bob@example.com");
    const membership = await memberOf(root.id, bob!.id);
    expect(membership?.status).toBe(OrgMembershipStatus.Accepted);
    expect(membership?.inviteEmail).toBeNull();
    expect(mailer.sent).toHaveLength(0);
  });

  test("should name the platform identity as the inviter of an identity's invitation", async () => {
    // Setup
    const { invitationService, root, seed, mailer } = await buildInvitations();
    const identityId = randomUUID();
    await seed.membership({
      scope: AccessScope.Organization,
      orgId: root.id,
      actor: { identityId },
      roles: [{ role: OrgMembershipRole.Admin }]
    });

    // Action
    await invitationService.inviteToOrg({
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
    const { invitationService, inRoot, root, keyStore } = await buildInvitations({ invitations: { isCloud: true } });
    const key = KeyStorePrefixes.OrgInviteDailyCount(root.id, InviteQuota.today(root.id).day);
    await keyStore.setItemWithExpiry(key, 60, String(InviteQuota.dailyLimit));

    // Action
    const invite = invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });

    // Assert
    await expect(invite).rejects.toThrow(QuotaExceededError);
    await expect(invite).rejects.toThrow(
      "Organizations on the free plan can send up to 50 invitations per day, and this organization has sent all of today's. Try again after 00:00 UTC, or upgrade your plan to remove the limit."
    );
  });

  test("should give the reservation back when Organizations refuses the members", async () => {
    // Setup
    const { invitationService, inRoot, root, keyStore, licenseService } = await buildInvitations({
      invitations: { isCloud: true }
    });
    licenseService.setPlan(root.id, { identityLimit: 1 });
    const key = KeyStorePrefixes.OrgInviteDailyCount(root.id, InviteQuota.today(root.id).day);

    // Action
    const invite = invitationService.inviteToOrg({
      actor: inRoot(),
      usernames: ["bob@example.com", "eve@example.com"]
    });

    // Assert
    await expect(invite).rejects.toMatchObject({ constructor: RuleViolationError, name: "InviteUser" });
    expect(Number(await keyStore.getItemPrimary(key)) || 0).toBe(0);
  });

  test("should count a reservation for what it added only", async () => {
    // Setup
    const { invitationService, inRoot, root, keyStore } = await buildInvitations({ invitations: { isCloud: true } });
    const key = KeyStorePrefixes.OrgInviteDailyCount(root.id, InviteQuota.today(root.id).day);

    // Action
    await invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com", "eve@example.com"] });

    // Assert
    expect(Number(await keyStore.getItemPrimary(key))).toBe(2);
  });
});

describe("InvitationService free plan invitations", () => {
  test("should not count invitations of a paid org or of a self-hosted instance", async () => {
    // Setup
    const paid = await buildInvitations({ invitations: { isCloud: true } });
    paid.licenseService.setPlan(paid.root.id, { slug: "pro" });
    const selfHosted = await buildInvitations({ invitations: { isCloud: false } });
    const keyOf = (fixture: typeof paid) =>
      KeyStorePrefixes.OrgInviteDailyCount(fixture.root.id, InviteQuota.today(fixture.root.id).day);

    // Action
    await paid.invitationService.inviteToOrg({ actor: paid.inRoot(), usernames: ["bob@example.com"] });
    await selfHosted.invitationService.inviteToOrg({ actor: selfHosted.inRoot(), usernames: ["bob@example.com"] });

    // Assert
    expect(await paid.keyStore.getItemPrimary(keyOf(paid))).toBeNull();
    expect(await selfHosted.keyStore.getItemPrimary(keyOf(selfHosted))).toBeNull();
  });
});
