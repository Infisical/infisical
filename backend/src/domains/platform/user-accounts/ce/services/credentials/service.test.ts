import { AccessScope } from "@app/db/schemas";
import { AuthenticationRefusedError, ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { AuthMethod, AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { BREACHED_PASSWORD_ERROR_NAME } from "@app/lib/validator/breached-password";

import { TokenType } from "../../models/one-time-token";
import { buildUserAccounts, TEST_AUTH_SECRET } from "../../testing/build-user-accounts";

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

const arrange = async ({ captcha = {} }: { captcha?: { secret?: string; siteKey?: string } } = {}) => {
  const accessControl = buildAccessControl();
  const { orgPermissionService, organizationStore } = buildOrganizations(accessControl);
  const accounts = buildUserAccounts({ ...accessControl, orgPermissionService, captcha });
  const revoked: string[] = [];
  accounts.sessionService.revokeAllSessions = async (userId: string) => {
    revoked.push(userId);
  };
  return { ...accounts, accessControl, organizationStore, revoked };
};

const hash = (password: string) => crypto.hashing().createHash(password, 4);

const recoveryToken = ({
  userId,
  jti = "jti-1",
  expiresIn = "15m"
}: {
  userId: string;
  jti?: string;
  expiresIn?: string;
}) =>
  crypto
    .jwt()
    .sign({ authTokenType: AuthTokenType.ACCOUNT_RECOVERY_TOKEN, userId, jti }, TEST_AUTH_SECRET, { expiresIn });

describe("CredentialService password setup", () => {
  test("should mail a setup code to a user without a password", async () => {
    // Setup
    const { credentialService, userStore, mailer } = await arrange();
    const user = userStore.add({ authMethods: [AuthMethod.GOOGLE], email: "ada@example.com" });

    // Action
    await credentialService.sendPasswordSetupEmail(user.id);

    // Assert
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({
      template: SmtpTemplates.SetupPassword,
      recipients: ["ada@example.com"],
      subjectLine: "Infisical Password Setup"
    });
  });

  test("should answer an SMTP failure with a readable error instead of a silent success", async () => {
    // Setup
    const { credentialService, userStore, mailer } = await arrange();
    const user = userStore.add({ authMethods: [AuthMethod.GOOGLE] });
    mailer.failWith = new Error("connect ECONNREFUSED");

    // Action
    const result = credentialService.sendPasswordSetupEmail(user.id);

    // Assert
    await expect(result).rejects.toBeInstanceOf(ExternalSystemError);
    await expect(result).rejects.toMatchObject({ name: "SmtpError" });
  });

  test("should refuse the setup email for a user that has not completed signup", async () => {
    // Setup
    const { credentialService, userStore, mailer } = await arrange();
    const user = userStore.add({ isAccepted: false });

    // Action
    const result = credentialService.sendPasswordSetupEmail(user.id);

    // Assert
    await expect(result).rejects.toThrow("You must complete signup to set a password");
    expect(mailer.sent).toHaveLength(0);
  });

  test("should set the password, enable email sign-in and sign the user out everywhere", async () => {
    // Setup
    const { credentialService, oneTimeTokenService, userStore, revoked } = await arrange();
    const user = userStore.add({ authMethods: [AuthMethod.GOOGLE] });
    const code = await oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_PASSWORD_SETUP, userId: user.id });

    // Action
    await credentialService.setupPassword({ userId: user.id, password: "a-Strong-passw0rd!", token: code });

    // Assert
    const row = userStore.row(user.id);
    expect(row?.authMethods).toContain(AuthMethod.EMAIL);
    expect(row?.hashedPassword).toBeTruthy();
    expect(revoked).toEqual([user.id]);
  });

  test("should refuse a breached password before the token is consumed", async () => {
    // Setup
    const { credentialService, oneTimeTokenService, userStore, breachedPasswordClient } = await arrange();
    const user = userStore.add({ authMethods: [AuthMethod.GOOGLE] });
    const code = await oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_PASSWORD_SETUP, userId: user.id });
    breachedPasswordClient.breached.add("password123");

    // Action
    const refused = credentialService.setupPassword({ userId: user.id, password: "password123", token: code });
    await expect(refused).rejects.toMatchObject({ name: BREACHED_PASSWORD_ERROR_NAME });
    await credentialService.setupPassword({ userId: user.id, password: "a-Strong-passw0rd!", token: code });

    // Assert
    expect(userStore.row(user.id)?.hashedPassword).toBeTruthy();
  });

  test("should refuse a wrong code", async () => {
    // Setup
    const { credentialService, userStore, revoked } = await arrange();
    const user = userStore.add({ authMethods: [AuthMethod.GOOGLE] });

    // Action
    const result = credentialService.setupPassword({
      userId: user.id,
      password: "a-Strong-passw0rd!",
      token: "000000"
    });

    // Assert
    await expect(result).rejects.toThrow("Expired or invalid token. Please try again.");
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    expect(revoked).toEqual([]);
  });
});

describe("CredentialService password reset", () => {
  test("should replace the password with a recovery token and refuse the same token twice", async () => {
    // Setup
    const { credentialService, userStore, revoked } = await arrange();
    const user = userStore.add({ hashedPassword: await hash("old-password") });
    const authorization = `Bearer ${recoveryToken({ userId: user.id })}`;

    // Action
    await credentialService.resetPasswordWithRecoveryToken({ authorization, newPassword: "a-Strong-passw0rd!" });
    const replay = credentialService.resetPasswordWithRecoveryToken({
      authorization,
      newPassword: "an-0ther-Passw0rd!"
    });

    // Assert
    expect(revoked).toEqual([user.id]);
    await expect(replay).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(replay).rejects.toThrow("Invalid recovery token");
  });

  test("should leave the token usable when the new password is breached", async () => {
    // Setup
    const { credentialService, userStore, breachedPasswordClient } = await arrange();
    const user = userStore.add({ hashedPassword: await hash("old-password") });
    const authorization = `Bearer ${recoveryToken({ userId: user.id })}`;
    breachedPasswordClient.breached.add("password123");

    // Action
    await expect(
      credentialService.resetPasswordWithRecoveryToken({ authorization, newPassword: "password123" })
    ).rejects.toMatchObject({ name: BREACHED_PASSWORD_ERROR_NAME });
    await credentialService.resetPasswordWithRecoveryToken({ authorization, newPassword: "a-Strong-passw0rd!" });

    // Assert
    expect(userStore.row(user.id)?.hashedPassword).not.toBe(undefined);
  });

  test("should refuse a missing or malformed bearer token", async () => {
    // Setup
    const { credentialService } = await arrange();

    // Action
    const result = credentialService.resetPasswordWithRecoveryToken({
      authorization: undefined,
      newPassword: "a-Strong-passw0rd!"
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
  });

  test("should refuse a token that has expired during the breach lookup", async () => {
    // Setup
    const { credentialService, userStore, breachedPasswordClient } = await arrange();
    const user = userStore.add({});
    const authorization = `Bearer ${recoveryToken({ userId: user.id, expiresIn: "1s" })}`;
    breachedPasswordClient.isBreached = async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      return false;
    };

    // Action
    const result = credentialService.resetPasswordWithRecoveryToken({
      authorization,
      newPassword: "a-Strong-passw0rd!"
    });

    // Assert
    await expect(result).rejects.toThrow("Invalid recovery token");
  });

  test("should refuse a user that signs in another way", async () => {
    // Setup
    const { credentialService, userStore } = await arrange();
    const user = userStore.add({ authMethods: [AuthMethod.GOOGLE] });
    const authorization = `Bearer ${recoveryToken({ userId: user.id })}`;

    // Action
    const result = credentialService.resetPasswordWithRecoveryToken({
      authorization,
      newPassword: "a-Strong-passw0rd!"
    });

    // Assert
    await expect(result).rejects.toThrow("Unable to reset password, no email authentication method is configured");
  });

  test("should change the password after the current one is proven", async () => {
    // Setup
    const { credentialService, userStore, revoked } = await arrange();
    const user = userStore.add({ hashedPassword: await hash("old-password") });

    // Action
    await credentialService.changePassword({
      userId: user.id,
      currentPassword: "old-password",
      newPassword: "a-Strong-passw0rd!"
    });

    // Assert
    expect(revoked).toEqual([user.id]);
    expect(userStore.row(user.id)?.hashedPassword).not.toBe(await hash("old-password"));
  });

  test("should check the current password before the breach list", async () => {
    // Setup
    const { credentialService, userStore, breachedPasswordClient } = await arrange();
    const user = userStore.add({ hashedPassword: await hash("old-password") });

    // Action
    const result = credentialService.changePassword({
      userId: user.id,
      currentPassword: "wrong",
      newPassword: "a-Strong-passw0rd!"
    });

    // Assert
    await expect(result).rejects.toThrow("Incorrect current password.");
    expect(breachedPasswordClient.checked).toEqual([]);
  });
});

describe("CredentialService account recovery", () => {
  const settle = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 20);
    });

  test("should mail a recovery code to an existing account", async () => {
    // Setup
    const { credentialService, userStore, mailer } = await arrange();
    userStore.add({ username: "ada@example.com", email: "ada@example.com" });

    // Action
    await credentialService.sendRecoveryEmail({ email: "ada@example.com", ip: "10.0.0.1" });
    await settle();

    // Assert
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({ template: SmtpTemplates.ResetPassword, recipients: ["ada@example.com"] });
  });

  test("should answer the same and send nothing for an unknown address", async () => {
    // Setup
    const { credentialService, mailer, emailDispatchMetrics } = await arrange();

    // Action
    await expect(
      credentialService.sendRecoveryEmail({ email: "nobody@example.com", ip: "10.0.0.1" })
    ).resolves.toBeUndefined();
    await settle();

    // Assert
    expect(mailer.sent).toHaveLength(0);
    expect(emailDispatchMetrics.requests.map((request) => request.outcome)).toEqual(["no-recipient"]);
  });

  test("should refuse a second request while the mailbox cools down", async () => {
    // Setup
    const { credentialService, userStore } = await arrange();
    userStore.add({ username: "ada@example.com", email: "ada@example.com" });
    await credentialService.sendRecoveryEmail({ email: "ada@example.com", ip: "10.0.0.1" });

    // Action
    const result = credentialService.sendRecoveryEmail({ email: "ada+1@example.com", ip: "10.0.0.2" });

    // Assert
    await expect(result).rejects.toThrow("Please wait before requesting another email");
  });

  test("should name the last login method for an account without email sign-in", async () => {
    // Setup
    const { credentialService, userStore, mailer, accessControl } = await arrange();
    const org = actorOrg();
    const user = userStore.add({
      authMethods: [AuthMethod.GOOGLE],
      username: "ada@example.com",
      email: "ada@example.com"
    });
    await accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId: org.id,
      actor: { userId: user.id },
      lastLoginAuthMethod: AuthMethod.GOOGLE,
      updatedAt: new Date()
    });

    // Action
    await credentialService.sendRecoveryEmail({ email: "ada@example.com", ip: "10.0.0.1" });
    await settle();

    // Assert
    expect(mailer.sent[0].substitutions).toMatchObject({ hasEmailAuth: false, lastLoginMethod: AuthMethod.GOOGLE });
  });

  test("should reject a recovery request whose captcha fails and count it", async () => {
    // Setup
    const { credentialService, emailDispatchMetrics } = await arrange({ captcha: { secret: "s", siteKey: "k" } });

    // Action
    const result = credentialService.sendRecoveryEmail({ email: "ada@example.com", ip: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toBeDefined();
    expect(emailDispatchMetrics.requests.map((request) => request.outcome)).toEqual(["captcha-rejected"]);
  });

  test("should exchange the emailed code for a recovery token", async () => {
    // Setup
    const { credentialService, userStore, oneTimeTokenService } = await arrange();
    const user = userStore.add({ username: "ada@example.com", email: "ada@example.com" });
    const code = await oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_PASSWORD_RESET, userId: user.id });

    // Action
    const result = await credentialService.verifyRecoveryEmail({ email: "ada@example.com", code });

    // Assert
    expect(result.userEncryptionVersion).toBe(2);
    expect(result.user.id).toBe(user.id);
    expect(crypto.jwt().verify(result.token, TEST_AUTH_SECRET)).toMatchObject({ userId: user.id });
  });

  test("should answer an unknown account and a wrong code identically", async () => {
    // Setup
    const { credentialService, userStore } = await arrange();
    userStore.add({ username: "ada@example.com", email: "ada@example.com" });

    // Action
    const unknown = credentialService.verifyRecoveryEmail({ email: "nobody@example.com", code: "000000" });
    await expect(unknown).rejects.toThrow("Invalid or expired verification request");
    const wrong = credentialService.verifyRecoveryEmail({ email: "ada@example.com", code: "000000" });

    // Assert
    await expect(wrong).rejects.toThrow("Invalid or expired verification request");
  });

  test("should enable email sign-in for an account that lacks it", async () => {
    // Setup
    const { credentialService, userStore } = await arrange();
    const user = userStore.add({ authMethods: [AuthMethod.GOOGLE] });

    // Action
    await credentialService.enableEmailAuth(`Bearer ${recoveryToken({ userId: user.id })}`);

    // Assert
    expect(userStore.row(user.id)?.authMethods).toEqual([AuthMethod.GOOGLE, AuthMethod.EMAIL]);
  });
});

describe("CredentialService.hashNewPassword", () => {
  test("should return a hash the password verifies against", async () => {
    // Setup
    const { credentialService } = await arrange();

    // Action
    const hashed = await credentialService.hashNewPassword("Correct-Horse-7!", { checkBreach: true });

    // Assert
    expect(await crypto.hashing().compareHash("Correct-Horse-7!", hashed)).toBe(true);
  });

  test("should refuse a breached password only when asked to check", async () => {
    // Setup
    const { credentialService, breachedPasswordClient } = await arrange();
    breachedPasswordClient.breached.add("Breached-Password-7!");

    // Action
    const unchecked = await credentialService.hashNewPassword("Breached-Password-7!", { checkBreach: false });
    const checked = credentialService.hashNewPassword("Breached-Password-7!", { checkBreach: true });

    // Assert
    await expect(checked).rejects.toThrow("known data breach");
    expect(typeof unchecked).toBe("string");
  });
});
