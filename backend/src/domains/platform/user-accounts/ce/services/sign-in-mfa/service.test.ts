import { AuthenticationRefusedError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { AuthMethod, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { TokenType } from "../../models/one-time-token";
import { arrangeSignIn, claimsOf, TSignInClaims } from "../../testing/arrange-sign-in";
import { TEST_AUTH_SECRET } from "../../testing/build-user-accounts";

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

describe("SignInMfaService", () => {
  const challenge = (userId: string, overrides: TSignInClaims = {}) =>
    crypto.jwt().sign(
      {
        authTokenType: AuthTokenType.MFA_TOKEN,
        authMethod: AuthMethod.EMAIL,
        userId,
        organizationId: "org-1",
        allowedMfaMethods: [MfaMethod.EMAIL],
        ...overrides
      },
      TEST_AUTH_SECRET,
      { expiresIn: "5m" }
    );

  test("should name the holder of a sign-in MFA token and refuse any other token", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();

    // Action
    const holder = await accounts.signInMfaService.authenticateMfaToken(challenge(user.id));
    const other = accounts.signInMfaService.authenticateMfaToken(
      challenge(user.id, { authTokenType: AuthTokenType.ACCESS_TOKEN })
    );

    // Assert
    expect(holder).toMatchObject({ userId: user.id, orgId: "org-1", allowedMfaMethods: [MfaMethod.EMAIL] });
    await expect(other).rejects.toThrow(new AuthenticationRefusedError({ message: "Unauthorized access" }));
  });

  test("should resend an email code only where email is allowed", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add({ email: "ada@example.com" });

    // Action
    const refused = await accounts.signInMfaService
      .resendMfaToken(user.id, [MfaMethod.TOTP])
      .catch((error: unknown) => error);
    await accounts.signInMfaService.resendMfaToken(user.id, [MfaMethod.EMAIL]);

    // Assert
    expect(refused).toEqual(
      new RuleViolationError({ message: "Email codes are not an allowed MFA method for this organization" })
    );
    expect(accounts.mailer.sent).toEqual([expect.objectContaining({ template: SmtpTemplates.EmailMfa })]);
  });

  test("should issue an MFA-verified session for a right email code", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id);
    const code = await accounts.oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_MFA, userId: user.id });

    // Action
    const { token, user: verified } = await accounts.signInMfaService.verifyMfaToken({
      userId: user.id,
      mfaToken: code,
      mfaMethod: MfaMethod.EMAIL,
      allowedMfaMethods: [MfaMethod.EMAIL],
      mfaJwtToken: challenge(user.id, { organizationId: org.id }),
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      orgId: org.id
    });

    // Assert
    expect(verified).toMatchObject({ id: user.id, hashedPassword: null });
    expect(claimsOf(token.access)).toMatchObject({
      organizationId: org.id,
      isMfaVerified: true,
      mfaMethod: MfaMethod.EMAIL
    });
  });

  test("should refuse a method the org does not allow", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();

    // Action
    const result = accounts.signInMfaService.verifyMfaToken({
      userId: user.id,
      mfaToken: "123456",
      mfaMethod: MfaMethod.TOTP,
      allowedMfaMethods: [MfaMethod.EMAIL],
      mfaJwtToken: challenge(user.id),
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0"
    });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Invalid MFA method. Use one of: email." }));
  });

  test("should answer a user with no recovery codes as a rule violation, without counting a failed attempt", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const handleFailedMfaAttempt = vi.spyOn(accounts.mfaLockoutService, "handleFailedMfaAttempt");

    // Action
    const error = await accounts.signInMfaService
      .verifyMfaToken({
        userId: user.id,
        mfaToken: "11111111",
        mfaMethod: MfaMethod.EMAIL,
        allowedMfaMethods: [MfaMethod.EMAIL],
        mfaJwtToken: "unused",
        ip: "127.0.0.1",
        userAgent: "test",
        isRecoveryCode: true
      })
      .catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect((error as RuleViolationError).message).toBe(
      "No recovery codes are configured for this account. Please use another MFA method."
    );
    expect(handleFailedMfaAttempt).not.toHaveBeenCalled();
  });

  test("should count a wrong recovery code as a failed attempt and refuse it as is", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    await accounts.mfaFactorService.activateMfa({ userId: user.id });
    const handleFailedMfaAttempt = vi.spyOn(accounts.mfaLockoutService, "handleFailedMfaAttempt");

    // Action
    const result = accounts.signInMfaService.verifyMfaToken({
      userId: user.id,
      mfaToken: "99999999",
      mfaMethod: MfaMethod.EMAIL,
      allowedMfaMethods: [MfaMethod.EMAIL],
      mfaJwtToken: "unused",
      ip: "127.0.0.1",
      userAgent: "test",
      isRecoveryCode: true
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(handleFailedMfaAttempt).toHaveBeenCalledWith(user.id);
  });

  test("should accept a recovery code and tell the user by mail", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add({ email: "ada@example.com" });
    const { recoveryCodes } = await accounts.mfaFactorService.activateMfa({ userId: user.id });

    // Action
    const { token } = await accounts.signInMfaService.verifyMfaToken({
      userId: user.id,
      mfaToken: recoveryCodes[0],
      mfaMethod: MfaMethod.EMAIL,
      allowedMfaMethods: [MfaMethod.EMAIL],
      mfaJwtToken: challenge(user.id),
      ip: "127.0.0.1",
      userAgent: "test",
      isRecoveryCode: true
    });

    // Assert
    expect(claimsOf(token.access)).toMatchObject({ isMfaVerified: true });
    expect(accounts.mailer.sent).toContainEqual(
      expect.objectContaining({ template: SmtpTemplates.MfaRecoveryCodeUsed, recipients: ["ada@example.com"] })
    );
  });

  test("should refuse a sign-in whose account was deleted after the first step", async () => {
    // Setup
    const accounts = arrangeSignIn();

    // Action
    const result = accounts.signInMfaService.verifyMfaToken({
      userId: "00000000-0000-4000-8000-000000000000",
      mfaToken: "11111111",
      mfaMethod: MfaMethod.EMAIL,
      allowedMfaMethods: [MfaMethod.EMAIL],
      mfaJwtToken: "unused",
      ip: "127.0.0.1",
      userAgent: "test"
    });

    // Assert
    await expect(result).rejects.toEqual(
      new AuthenticationRefusedError({ message: "This account no longer exists. Sign in again." })
    );
  });
});
