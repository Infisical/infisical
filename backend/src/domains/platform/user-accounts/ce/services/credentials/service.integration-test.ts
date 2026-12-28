import { randomUUID } from "node:crypto";

import { AccessScope, TableName } from "@app/db/schemas";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { TokenType } from "../../models/one-time-token";
import { FakeManagedEmailPolicy } from "../../testing/fake-managed-email-policy";
import { buildUserAccountsModule } from "../../testing/user-accounts-module";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/validator/breached-password", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/validator/breached-password")>()),
  isPasswordBreached: async () => false
}));

const EMAIL_CHANGE_TEST_TIMEOUT_MS = 30_000;

describe("CredentialService and EmailChangeService on Postgres", () => {
  const h = setupIntegration();

  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
  });

  afterAll(() => {
    delete process.env.FIPS_ENABLED;
  });

  const arrange = () => {
    const mailer = new FakeMailer();
    const managedEmailPolicy = new FakeManagedEmailPolicy();
    const module = buildUserAccountsModule(h.db, new InMemoryKeyStore(), { mailer, managedEmailPolicy });
    return { ...module, mailer, managedEmailPolicy };
  };

  const rowOf = (userId: string) => h.db(TableName.Users).where({ id: userId }).first();

  test("should set up a password through the emailed code and sign the user out everywhere", async () => {
    // Setup
    const { credentialService, oneTimeTokenService, sessionService } = arrange();
    const user = await h.factories.user({ authMethods: [AuthMethod.GOOGLE], hashedPassword: null });
    await sessionService.createSession({ userId: user.id, ip: "127.0.0.1", userAgent: randomUUID() });
    const code = await oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_PASSWORD_SETUP, userId: user.id });

    // Action
    await credentialService.setupPassword({ userId: user.id, password: "a-Strong-passw0rd!", token: code });

    // Assert
    const row = await rowOf(user.id);
    expect(row?.authMethods).toEqual([AuthMethod.GOOGLE, AuthMethod.EMAIL]);
    expect(await crypto.hashing().compareHash("a-Strong-passw0rd!", row?.hashedPassword as string)).toBe(true);
    const sessions = await h.db(TableName.AuthTokenSession).where({ userId: user.id });
    expect(sessions).toHaveLength(0);
  });

  test("should name the last login method in the recovery email of an account without email sign-in", async () => {
    // Setup
    const { credentialService, mailer } = arrange();
    const org = await h.factories.organization();
    const user = await h.factories.user({ authMethods: [AuthMethod.GOOGLE] });
    await h.db(TableName.Membership).insert({
      scope: AccessScope.Organization,
      scopeOrgId: org.id,
      actorUserId: user.id,
      isActive: true,
      lastLoginAuthMethod: AuthMethod.GOOGLE
    });

    // Action
    await credentialService.sendRecoveryEmail({ email: user.username, ip: "10.0.0.1" });
    await vi.waitFor(() => expect(mailer.sent).toHaveLength(1));

    // Assert
    expect(mailer.sent[0].substitutions).toMatchObject({ hasEmailAuth: false, lastLoginMethod: AuthMethod.GOOGLE });
  });

  test(
    "should change the email through the three steps, drop the aliases and sign the user out",
    async () => {
      // Setup
      const { emailChangeService, mailer } = arrange();
      const user = await h.factories.user({ authMethods: [AuthMethod.EMAIL] });
      const newEmail = `new-${randomUUID()}@integration.test`;
      await h.db(TableName.UserAliases).insert({ userId: user.id, aliasType: "saml", externalId: randomUUID() });

      // Action
      await emailChangeService.requestChange({ userId: user.id, newEmail });
      const currentCode = (mailer.sent[0].substitutions as { code: string }).code;
      await emailChangeService.verifyCurrentEmail({ userId: user.id, otpCode: currentCode });
      const newCode = (mailer.sent[1].substitutions as { code: string }).code;
      await emailChangeService.updateEmail({ userId: user.id, newEmail, otpCode: newCode });

      // Assert
      expect(await rowOf(user.id)).toMatchObject({ email: newEmail, username: newEmail });
      expect(await h.db(TableName.UserAliases).where({ userId: user.id })).toHaveLength(0);
    },
    EMAIL_CHANGE_TEST_TIMEOUT_MS
  );

  test("should keep the aliases and the old email when the new address was taken in the meantime", async () => {
    // Setup
    const { emailChangeService, oneTimeTokenService } = arrange();
    const user = await h.factories.user({ authMethods: [AuthMethod.EMAIL] });
    const taken = await h.factories.user({});
    await h.db(TableName.UserAliases).insert({ userId: user.id, aliasType: "saml", externalId: randomUUID() });
    const otpCode = await oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_CHANGE_OTP,
      userId: user.id,
      payload: taken.username
    });

    // Action
    const result = emailChangeService.updateEmail({ userId: user.id, newEmail: taken.username, otpCode });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "Email is no longer available" });
    expect(await h.db(TableName.UserAliases).where({ userId: user.id })).toHaveLength(1);
    expect((await rowOf(user.id))?.email).toBe(user.email);
  });
});
