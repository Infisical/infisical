import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { OrgPermissionMemberActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { actorContext, userPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { crypto } from "@app/lib/crypto/cryptography";

import { InviteQuota } from "../../models/invite-quota";
import { buildInvitations, expectSignupLink } from "../../testing/build-invitations";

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

describe("InvitationResendService.resendInvitation", () => {
  const invited = async (options: Parameters<typeof buildInvitations>[0] = {}) => {
    const fixture = await buildInvitations({
      ...options,
      invitations: { isSmtpConfigured: false, ...options.invitations }
    });
    await fixture.invitationService.inviteToOrg({ actor: fixture.inRoot(), usernames: ["bob@example.com"] });
    const bob = await fixture.userByEmail("bob@example.com");
    const membership = await fixture.memberOf(fixture.root.id, bob!.id);
    return { ...fixture, bob: bob!, membershipId: membership!.id };
  };

  test("should refuse a membership of another org or one already accepted", async () => {
    // Setup
    const { invitationResendService, inRoot, root, inviter, memberOf } = await invited();
    const accepted = await memberOf(root.id, inviter.id);

    // Action
    const missing = invitationResendService.resendInvitation({
      actor: inRoot(),
      orgId: root.id,
      membershipId: randomUUID()
    });
    const done = invitationResendService.resendInvitation({
      actor: inRoot(),
      orgId: root.id,
      membershipId: accepted!.id
    });

    // Assert
    await expect(missing).rejects.toThrow(EntityNotFoundError);
    await expect(done).rejects.toThrow(new RuleViolationError({ message: "Organization invitation already accepted" }));
  });

  test("should return a fresh signup link without SMTP", async () => {
    // Setup
    const { invitationResendService, inRoot, root, membershipId } = await invited();

    // Action
    const { signupToken } = await invitationResendService.resendInvitation({
      actor: inRoot(),
      orgId: root.id,
      membershipId
    });

    // Assert
    expect(signupToken?.email).toBe("bob@example.com");
    expectSignupLink(signupToken?.link?.split("&organization_id=")[0], "&to=bob@example.com");
  });

  test("should mail the invitation and stamp the reminder with SMTP", async () => {
    // Setup
    const { invitationResendService, inRoot, root, membershipId, mailer, memberOf, bob } = await invited({
      invitations: { isSmtpConfigured: true }
    });
    mailer.sent = [];

    // Action
    const result = await invitationResendService.resendInvitation({ actor: inRoot(), orgId: root.id, membershipId });

    // Assert
    expect(result).toEqual({ signupToken: undefined });
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0].recipients).toEqual(["bob@example.com"]);
    expect((await memberOf(root.id, bob.id))?.toJSON().lastInvitedAt).toBeTruthy();
  });

  test("should refuse to resend to a non-admin when email login is disabled", async () => {
    // Setup
    const fixture = await buildInvitations({ emailLogin: false, invitations: { isSmtpConfigured: false } });
    const bob = fixture.userStore.add({ email: "bob@example.com", username: "bob@example.com" });
    const membership = await fixture.addMember(fixture.root.id, bob.id, OrgMembershipRole.Member, {
      status: OrgMembershipStatus.Invited,
      inviteEmail: "bob@example.com"
    });

    // Action
    const resend = fixture.invitationResendService.resendInvitation({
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

describe("InvitationResendService.resendInvitation privilege boundary", () => {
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
    const fixture = await buildInvitations({
      newPrivilegeSystem,
      emailLogin,
      invitations: { isSmtpConfigured: false }
    });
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
      fixture.invitationResendService.resendInvitation({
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
});

describe("InvitationResendService free plan invitations", () => {
  test("should count a mailed resend against the day's quota and give it back when the mail fails", async () => {
    // Setup
    const { invitationService, invitationResendService, inRoot, root, keyStore, userByEmail, memberOf, mailer } =
      await buildInvitations({
        invitations: { isCloud: true }
      });
    await invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });
    const bob = await userByEmail("bob@example.com");
    const membership = await memberOf(root.id, bob!.id);
    const key = KeyStorePrefixes.OrgInviteDailyCount(root.id, InviteQuota.today(root.id).day);

    // Action
    await invitationResendService.resendInvitation({ actor: inRoot(), orgId: root.id, membershipId: membership!.id });
    const afterResend = Number(await keyStore.getItemPrimary(key));
    mailer.failWith = new Error("smtp down");
    const failed = invitationResendService.resendInvitation({
      actor: inRoot(),
      orgId: root.id,
      membershipId: membership!.id
    });

    // Assert
    expect(afterResend).toBe(2);
    await expect(failed).rejects.toThrow("smtp down");
    expect(Number(await keyStore.getItemPrimary(key))).toBe(2);
  });
});

describe("InvitationResendService.resendInvitationAsServerAdmin", () => {
  test("should mail a fresh link with no quota and answer the membership row", async () => {
    // Setup
    const { invitationService, invitationResendService, inRoot, root, inviter, userByEmail, memberOf, mailer } =
      await buildInvitations();
    await invitationService.inviteToOrg({ actor: inRoot(), usernames: ["bob@example.com"] });
    const bob = await userByEmail("bob@example.com");
    const membership = await memberOf(root.id, bob!.id);
    mailer.sent = [];

    // Action
    const resent = await invitationResendService.resendInvitationAsServerAdmin({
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
    const { invitationResendService, root, inviter, memberOf } = await buildInvitations();
    const accepted = await memberOf(root.id, inviter.id);

    // Action
    const missing = invitationResendService.resendInvitationAsServerAdmin({
      orgId: root.id,
      membershipId: randomUUID(),
      adminUserId: inviter.id
    });
    const done = invitationResendService.resendInvitationAsServerAdmin({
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
