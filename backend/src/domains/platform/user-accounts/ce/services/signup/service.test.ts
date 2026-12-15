import {
  EntityNotFoundError,
  ExternalSystemError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { TInstanceConfigSettings } from "@app/domains/platform/instance-config-core/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { AuthMethod, AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { UserAliasType } from "../../models/user-alias";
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

const arrange = ({
  settings = {},
  captcha = {}
}: {
  settings?: Partial<TInstanceConfigSettings>;
  captcha?: { secret?: string; siteKey?: string };
} = {}) => {
  const accessControl = buildAccessControl();
  const { orgPermissionService } = buildOrganizations(accessControl);
  return buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    instanceConfigService: new FakeInstanceConfigService({ settings }),
    captcha
  });
};

const IP = "203.0.113.7";

const codeMailedTo = (mailer: ReturnType<typeof arrange>["mailer"], email: string) => {
  const mail = mailer.sent.find(
    (sent) => sent.template === SmtpTemplates.SignupEmailVerification && sent.recipients.includes(email)
  );
  return (mail?.substitutions as { code: string } | undefined)?.code;
};

describe("SignupService.beginEmailSignup", () => {
  test("should mail a signup code to an address nobody holds", async () => {
    // Setup
    const { signupService, mailer, emailDispatchMetrics, userStore } = arrange();

    // Action
    const { cooldownSeconds } = await signupService.beginEmailSignup({ email: "ada@example.com", ip: IP });

    // Assert
    expect(cooldownSeconds).toBeGreaterThan(0);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({
      template: SmtpTemplates.SignupEmailVerification,
      recipients: ["ada@example.com"]
    });
    const code = codeMailedTo(mailer, "ada@example.com");
    expect(code).toMatch(/^\d{6}$/);
    expect(mailer.sent[0].subjectLine).toBe(`Infisical confirmation code: ${code}`);
    expect(emailDispatchMetrics.requests).toEqual([
      expect.objectContaining({ email: "ada@example.com", outcome: "sent" })
    ]);
    expect(await userStore.findByUsername("ada@example.com")).toBeNull();
  });

  test("should refuse when the instance closed signups", async () => {
    // Setup
    const { signupService, mailer } = arrange({ settings: { allowSignUp: false } });

    // Action
    const result = signupService.beginEmailSignup({ email: "ada@example.com", ip: IP });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(result).rejects.toThrow("Signup's are disabled");
    expect(mailer.sent).toHaveLength(0);
  });

  test("should refuse an address outside the domains the instance allows", async () => {
    // Setup
    const { signupService, mailer } = arrange({ settings: { allowedSignUpDomain: "example.org" } });

    // Action
    const result = signupService.beginEmailSignup({ email: "ada@example.com", ip: IP });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(result).rejects.toThrow("Email with a domain (@example.com) is not supported");
    expect(mailer.sent).toHaveLength(0);
  });

  test("should refuse a disposable address", async () => {
    // Setup
    const { signupService, mailer } = arrange();

    // Action
    const result = signupService.beginEmailSignup({ email: "ada@mailinator.com", ip: IP });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("Disposable email addresses cannot be used to sign up");
    expect(mailer.sent).toHaveLength(0);
  });

  test("should refuse an address on a domain whose org enforces SSO", async () => {
    // Setup
    const { signupService, mailer, ssoEnforcedDomains } = arrange();
    ssoEnforcedDomains.enforce("example.com");

    // Action
    const result = signupService.beginEmailSignup({ email: "ada@example.com", ip: IP });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Your organization requires single sign-on. Please sign in through your identity provider instead of email and password."
    );
    expect(mailer.sent).toHaveLength(0);
  });

  test("should record a refused captcha before refusing", async () => {
    // Setup
    const { signupService, mailer, emailDispatchMetrics } = arrange({
      captcha: { secret: "secret", siteKey: "site-key" }
    });

    // Action
    const result = signupService.beginEmailSignup({ email: "ada@example.com", ip: IP, captchaToken: "bad-token" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    expect(emailDispatchMetrics.requests).toEqual([
      expect.objectContaining({ email: "ada@example.com", outcome: "captcha-rejected" })
    ]);
    expect(mailer.sent).toHaveLength(0);
  });

  test("should send an account that finished signing up a note instead of a code", async () => {
    // Setup
    const { signupService, mailer, emailDispatchMetrics, userStore } = arrange();
    userStore.add({ username: "ada@example.com", email: "ada@example.com", isAccepted: true });

    // Action
    await signupService.beginEmailSignup({ email: "ada@example.com", ip: IP });

    // Assert
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({
      template: SmtpTemplates.SignupExistingAccount,
      subjectLine: "Sign-up Request for Your Infisical Account",
      recipients: ["ada@example.com"],
      substitutions: {
        email: "ada@example.com",
        loginUrl: "https://app.infisical.test/login",
        resetPasswordUrl: "https://app.infisical.test/account-recovery"
      }
    });
    expect(emailDispatchMetrics.requests).toEqual([
      expect.objectContaining({ email: "ada@example.com", outcome: "existing-account" })
    ]);
  });

  test("should answer an existing account like a new one when the note fails to send", async () => {
    // Setup
    const { signupService, mailer, userStore } = arrange();
    userStore.add({ username: "ada@example.com", email: "ada@example.com", isAccepted: true });
    mailer.failWith = new Error("connect ECONNREFUSED");

    // Action
    const result = await signupService.beginEmailSignup({ email: "ada@example.com", ip: IP });

    // Assert
    expect(result.cooldownSeconds).toBeGreaterThan(0);
  });

  test("should mail a code to an account an invitation created", async () => {
    // Setup
    const { signupService, mailer, userStore } = arrange();
    userStore.add({ username: "ada@example.com", email: "ada@example.com", isAccepted: false });

    // Action
    await signupService.beginEmailSignup({ email: "ada@example.com", ip: IP });

    // Assert
    expect(codeMailedTo(mailer, "ada@example.com")).toMatch(/^\d{6}$/);
  });

  test("should answer a failed code mail with a readable error", async () => {
    // Setup
    const { signupService, mailer } = arrange();
    mailer.failWith = new Error("connect ECONNREFUSED");

    // Action
    const result = signupService.beginEmailSignup({ email: "ada@example.com", ip: IP });

    // Assert
    await expect(result).rejects.toBeInstanceOf(ExternalSystemError);
    await expect(result).rejects.toMatchObject({ name: "SmtpError" });
  });
});

describe("SignupService.verifyEmailSignup", () => {
  const beginAndReadCode = async (accounts: ReturnType<typeof arrange>, email: string) => {
    await accounts.signupService.beginEmailSignup({ email, ip: IP });
    return codeMailedTo(accounts.mailer, email) as string;
  };

  test("should create the account once the code proves the address and issue a signup token", async () => {
    // Setup
    const accounts = arrange();
    const code = await beginAndReadCode(accounts, "ada@example.com");

    // Action
    const { user, token } = await accounts.signupService.verifyEmailSignup({ email: "ada@example.com", code });

    // Assert
    expect(user.toJSON()).toMatchObject({
      username: "ada@example.com",
      email: "ada@example.com",
      isEmailVerified: true,
      isAccepted: false
    });
    expect(await accounts.userStore.findByUsername("ada@example.com")).not.toBeNull();
    expect(crypto.jwt().verify(token, TEST_AUTH_SECRET)).toMatchObject({
      authTokenType: AuthTokenType.SIGNUP_TOKEN,
      userId: user.id
    });
  });

  test("should take the account an invitation created instead of creating another", async () => {
    // Setup
    const accounts = arrange();
    const invited = accounts.userStore.add({
      username: "ada@example.com",
      email: "ada@example.com",
      isAccepted: false,
      isEmailVerified: false
    });
    const code = await beginAndReadCode(accounts, "ada@example.com");

    // Action
    const { user } = await accounts.signupService.verifyEmailSignup({ email: "ada@example.com", code });

    // Assert
    expect(user.id).toBe(invited.id);
    expect(accounts.userStore.row(invited.id)?.isEmailVerified).toBe(true);
  });

  test("should refuse a wrong code and create nothing", async () => {
    // Setup
    const accounts = arrange();
    const code = await beginAndReadCode(accounts, "ada@example.com");
    const wrongCode = code === "000000" ? "111111" : "000000";

    // Action
    const result = accounts.signupService.verifyEmailSignup({ email: "ada@example.com", code: wrongCode });

    // Assert
    await expect(result).rejects.toThrow();
    expect(await accounts.userStore.findByUsername("ada@example.com")).toBeNull();
  });

  test("should refuse an account that already finished signing up", async () => {
    // Setup
    const accounts = arrange();
    const invited = accounts.userStore.add({
      username: "ada@example.com",
      email: "ada@example.com",
      isAccepted: false
    });
    const code = await beginAndReadCode(accounts, "ada@example.com");
    accounts.userStore.add({ ...invited, isAccepted: true });

    // Action
    const result = accounts.signupService.verifyEmailSignup({ email: "ada@example.com", code });

    // Assert
    await expect(result).rejects.toEqual(
      new RuleViolationError({ message: "Invalid or expired verification request" })
    );
  });

  test("should refuse when the instance closed signups", async () => {
    // Setup
    const { signupService } = arrange({ settings: { allowSignUp: false } });

    // Action
    const result = signupService.verifyEmailSignup({ email: "ada@example.com", code: "123456" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(result).rejects.toThrow("Signup's are disabled");
  });
});

describe("SignupService.recordOnboardingResponse", () => {
  test("should merge later answers into the one row for the user and org", async () => {
    // Setup
    const { signupService, onboardingResponseStore } = arrange();
    await signupService.recordOnboardingResponse({
      userId: "user-1",
      orgId: "org-1",
      selectedProducts: ["secret-manager", "pam"]
    });

    // Action
    await signupService.recordOnboardingResponse({
      userId: "user-1",
      orgId: "org-1",
      launchDestination: "pam",
      attributionSource: "A friend"
    });

    // Assert
    expect(await onboardingResponseStore.find({ userId: "user-1", orgId: "org-1" })).toMatchObject({
      selectedProducts: ["secret-manager", "pam"],
      isExploring: false,
      launchDestination: "pam",
      attributionSource: "A friend"
    });
  });

  test("should record an empty product list as just exploring", async () => {
    // Setup
    const { signupService, onboardingResponseStore } = arrange();

    // Action
    await signupService.recordOnboardingResponse({ userId: "user-1", orgId: "org-1", selectedProducts: [] });

    // Assert
    expect(await onboardingResponseStore.find({ userId: "user-1", orgId: "org-1" })).toMatchObject({
      selectedProducts: [],
      isExploring: true
    });
  });

  test("should write nothing when nothing was answered", async () => {
    // Setup
    const { signupService, onboardingResponseStore } = arrange();

    // Action
    await signupService.recordOnboardingResponse({ userId: "user-1", orgId: "org-1" });

    // Assert
    expect(await onboardingResponseStore.find({ userId: "user-1", orgId: "org-1" })).toBeNull();
  });
});

describe("SignupService.sendEmailVerificationCode", () => {
  const signupToken = (claims: { userId: string; aliasId?: string; authTokenType?: AuthTokenType }) =>
    crypto.jwt().sign({ authTokenType: AuthTokenType.SIGNUP_TOKEN, ...claims }, TEST_AUTH_SECRET, { expiresIn: "1h" });

  test("should mail a confirmation code to an unverified account's email", async () => {
    // Setup
    const { signupService, userStore, mailer } = arrange();
    const row = userStore.add({ email: "ada@example.com", isEmailVerified: false });

    // Action
    await signupService.sendEmailVerificationCode(signupToken({ userId: row.id }));

    // Assert
    expect(mailer.sent).toHaveLength(1);
    const { code } = mailer.sent[0].substitutions as { code: string };
    expect(mailer.sent[0]).toMatchObject({
      template: SmtpTemplates.EmailVerification,
      recipients: ["ada@example.com"],
      subjectLine: `Infisical confirmation code: ${code}`
    });
  });

  test("should judge the alias the token names rather than the account", async () => {
    // Setup
    const { signupService, userStore, userAliasStore, mailer } = arrange();
    const row = userStore.add({ email: "ada@example.com", isEmailVerified: true });
    const alias = userAliasStore.add(row.id, { aliasType: UserAliasType.GOOGLE, isEmailVerified: false });

    // Action
    await signupService.sendEmailVerificationCode(signupToken({ userId: row.id, aliasId: alias.id }));

    // Assert
    expect(mailer.sent).toHaveLength(1);
  });

  test("should refuse an already verified address with the legacy error name", async () => {
    // Setup
    const { signupService, userStore, mailer } = arrange();
    const row = userStore.add({ email: "ada@example.com", isEmailVerified: true });

    // Action
    const result = signupService.sendEmailVerificationCode(signupToken({ userId: row.id }));

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toMatchObject({ name: "Invalid token", message: "The request is invalid" });
    expect(mailer.sent).toHaveLength(0);
  });

  test("should refuse a token that is not a signup token", async () => {
    // Setup
    const { signupService, userStore } = arrange();
    const row = userStore.add({ isEmailVerified: false });

    // Action
    const result = signupService.sendEmailVerificationCode(
      signupToken({ userId: row.id, authTokenType: AuthTokenType.ACCOUNT_RECOVERY_TOKEN })
    );

    // Assert
    await expect(result).rejects.toMatchObject({ name: "Invalid auth token type" });
  });

  test("should refuse a token for an account that no longer exists or has no email", async () => {
    // Setup
    const { signupService, userStore } = arrange();
    const row = userStore.add({ email: null, isEmailVerified: false });

    // Action
    const missing = signupService.sendEmailVerificationCode(
      signupToken({ userId: "00000000-0000-0000-0000-000000000000" })
    );
    const noEmail = signupService.sendEmailVerificationCode(signupToken({ userId: row.id }));

    // Assert
    await expect(missing).rejects.toThrow("Invalid token");
    await expect(noEmail).rejects.toThrow("Invalid token");
  });

  test("should report an alias the account does not hold as not found", async () => {
    // Setup
    const { signupService, userStore, userAliasStore } = arrange();
    const row = userStore.add({ isEmailVerified: false });
    const othersAlias = userAliasStore.add(userStore.add().id);

    // Action
    const result = signupService.sendEmailVerificationCode(signupToken({ userId: row.id, aliasId: othersAlias.id }));

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toMatchObject({ name: `User alias with ID '${othersAlias.id}' not found` });
  });
});

describe("SignupService.within", () => {
  test("should name the person, set the password and accept the account", async () => {
    // Setup
    const { signupService, userStore } = arrange();
    const row = userStore.add({ isAccepted: false, firstName: null, lastName: null, isEmailVerified: true });

    // Action
    const user = await signupService.within({} as never).completeEmailSignup({
      userId: row.id,
      firstName: "Ada",
      lastName: "Lovelace",
      hashedPassword: "hashed"
    });

    // Assert
    expect(user.toJSON()).toMatchObject({ firstName: "Ada", lastName: "Lovelace", isAccepted: true });
    expect(userStore.row(row.id)).toMatchObject({
      firstName: "Ada",
      lastName: "Lovelace",
      isAccepted: true,
      hashedPassword: "hashed"
    });
  });

  test("should keep the last name when completing without one", async () => {
    // Setup
    const { signupService, userStore } = arrange();
    const row = userStore.add({ isAccepted: false, lastName: "Lovelace" });

    // Action
    await signupService.within({} as never).completeEmailSignup({
      userId: row.id,
      firstName: "Ada",
      hashedPassword: "hashed"
    });

    // Assert
    expect(userStore.row(row.id)?.lastName).toBe("Lovelace");
  });

  test("should refuse to complete an account that doesn't exist", async () => {
    // Setup
    const { signupService } = arrange();

    // Action
    const result = signupService.within({} as never).completeEmailSignup({
      userId: "00000000-0000-0000-0000-000000000000",
      firstName: "Ada",
      hashedPassword: "hashed"
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("Invalid token");
  });

  test("should verify the alias and the account a provider signup proved", async () => {
    // Setup
    const { signupService, userStore, userAliasStore } = arrange();
    const row = userStore.add({ isAccepted: false, isEmailVerified: false, isGoogleVerified: false });
    const alias = userAliasStore.add(row.id, { aliasType: UserAliasType.GOOGLE, isEmailVerified: false });

    // Action
    const user = await signupService.within({} as never).confirmProviderSignup({
      userId: row.id,
      aliasId: alias.id,
      authMethod: AuthMethod.GOOGLE
    });

    // Assert
    expect(user.isAccepted).toBe(true);
    expect(userStore.row(row.id)).toMatchObject({ isEmailVerified: true, isAccepted: true, isGoogleVerified: true });
    expect(userAliasStore.all().find((each) => each.id === alias.id)?.isEmailVerified).toBe(true);
  });

  test("should refuse an alias of another account and write nothing", async () => {
    // Setup
    const { signupService, userStore, userAliasStore } = arrange();
    const row = userStore.add({ isAccepted: false, isEmailVerified: false });
    const other = userStore.add();
    const alias = userAliasStore.add(other.id, { isEmailVerified: false });

    // Action
    const result = signupService.within({} as never).confirmProviderSignup({
      userId: row.id,
      aliasId: alias.id,
      authMethod: AuthMethod.GOOGLE
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    expect(userStore.row(row.id)).toMatchObject({ isEmailVerified: false, isAccepted: false });
    expect(userAliasStore.all().find((each) => each.id === alias.id)?.isEmailVerified).toBe(false);
  });
});
