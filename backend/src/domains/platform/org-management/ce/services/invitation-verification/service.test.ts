import { OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TokenType } from "@app/domains/platform/user-accounts/ce/module";
import { TEST_AUTH_SECRET } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { buildInvitations } from "../../testing/build-invitations";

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

describe("InvitationVerificationService.verifyInvitation", () => {
  const withLink = async () => {
    const fixture = await buildInvitations({ invitations: { isSmtpConfigured: false } });
    const { signUpTokens } = await fixture.invitationService.inviteToOrg({
      actor: fixture.inRoot(),
      usernames: ["bob@example.com"]
    });
    return { ...fixture, code: fixture.tokenOf(signUpTokens![0].link) };
  };

  test("should spend the code, verify the email and issue a signup token for this org", async () => {
    // Setup
    const { invitationVerificationService, root, code, userByEmail } = await withLink();

    // Action
    const result = await invitationVerificationService.verifyInvitation({
      orgId: root.id,
      email: "bob@example.com",
      code
    });

    // Assert
    const bob = await userByEmail("bob@example.com");
    expect(bob?.isEmailVerified).toBe(true);
    expect(result.organizationName).toBe("Corp");
    expect(crypto.jwt().verify(result.token as string, TEST_AUTH_SECRET)).toMatchObject({
      authTokenType: AuthTokenType.SIGNUP_TOKEN,
      userId: bob!.id,
      organizationId: root.id
    });
    await expect(
      invitationVerificationService.verifyInvitation({ orgId: root.id, email: "bob@example.com", code })
    ).rejects.toThrow();
  });

  test("should issue no token to an account that finished signing up", async () => {
    // Setup
    const { invitationVerificationService, root, code, userStore, userByEmail } = await withLink();
    const bob = await userByEmail("bob@example.com");
    userStore.add({ ...userStore.row(bob!.id), isAccepted: true });

    // Action
    const result = await invitationVerificationService.verifyInvitation({
      orgId: root.id,
      email: "bob@example.com",
      code
    });

    // Assert
    expect(result).toEqual({ organizationName: "Corp" });
  });

  test("should issue a token in an org enforcing SSO only to an admin it lets bypass", async () => {
    // Setup
    const { invitationVerificationService, root, userStore, addMember, oneTimeTokenService } = await buildInvitations({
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
    const asMember = await invitationVerificationService.verifyInvitation({
      orgId: root.id,
      email: "bob@example.com",
      code: memberCode
    });
    const asAdmin = await invitationVerificationService.verifyInvitation({
      orgId: root.id,
      email: "eve@example.com",
      code: adminCode
    });

    // Assert
    expect(asMember.token).toBeUndefined();
    expect(asAdmin.token).toBeDefined();
  });

  test("should refuse an unknown user, a member and an address with no invitation", async () => {
    // Setup
    const { invitationVerificationService, root, inviter, userStore } = await buildInvitations();
    userStore.add({ email: "carol@example.com", username: "carol@example.com" });

    // Action
    const unknown = invitationVerificationService.verifyInvitation({
      orgId: root.id,
      email: "nobody@example.com",
      code: "x"
    });
    const member = invitationVerificationService.verifyInvitation({
      orgId: root.id,
      email: inviter.username,
      code: "x"
    });
    const none = invitationVerificationService.verifyInvitation({
      orgId: root.id,
      email: "carol@example.com",
      code: "x"
    });

    // Assert
    await expect(unknown).rejects.toThrow(new EntityNotFoundError({ message: "User not found" }));
    await expect(member).rejects.toThrow(
      new RuleViolationError({ message: "User is already a member of this organization" })
    );
    await expect(none).rejects.toThrow(new EntityNotFoundError({ message: "No pending invitation found" }));
  });

  test("should accept an earlier link with email login disabled but issue no signup token", async () => {
    // Setup
    const { invitationVerificationService, root, userStore, addMember, oneTimeTokenService, userByEmail } =
      await buildInvitations({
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
    const result = await invitationVerificationService.verifyInvitation({
      orgId: root.id,
      email: "invitee@corp.com",
      code
    });

    // Assert
    expect(result).toEqual({ organizationName: "Corp" });
    expect((await userByEmail("invitee@corp.com"))?.isEmailVerified).toBe(true);
  });
});
