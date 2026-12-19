import { OrgMembershipRole } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { LoginMethod } from "@app/domains/platform/instance-config-core/ce/module";
import { AuthMethod, AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import { recordUserSignInAttempt } from "@app/lib/telemetry/metrics";

import { arrangeSignIn, claimsOf, passwordUser } from "../../testing/arrange-sign-in";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/telemetry/metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/telemetry/metrics")>()),
  recordUserSignInAttempt: vi.fn()
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

describe("PasswordSignInService.loginGenServerPublicKey", () => {
  test("should answer with the account's salt and a server key, and save the handshake", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add(
      { username: "ada@example.com", email: "ada@example.com" },
      { salt: "salt", verifier: "00ff" }
    );

    // Action
    const result = await accounts.passwordSignInService.loginGenServerPublicKey({
      email: "ada@example.com",
      clientPublicKey: "client-key"
    });

    // Assert
    expect(result.salt).toBe("salt");
    expect(result.serverPublicKey).toEqual(expect.any(String));
    expect(accounts.userStore.keyMaterial(user.id)).toMatchObject({ clientPublicKey: "client-key" });
  });

  test("should pick the account whose username matches exactly when several differ only in case", async () => {
    // Setup
    const accounts = arrangeSignIn();
    accounts.userStore.add({ username: "Ada@example.com" }, { salt: "upper", verifier: "00ff" });
    accounts.userStore.add({ username: "ada@example.com" }, { salt: "lower", verifier: "00ff" });

    // Action
    const result = await accounts.passwordSignInService.loginGenServerPublicKey({
      email: "ada@example.com",
      clientPublicKey: "client-key"
    });

    // Assert
    expect(result.salt).toBe("lower");
  });

  const withKeys = { salt: "salt", verifier: "00ff" };
  test.each([
    ["no account has the email", null, null],
    ["the account never accepted", { username: "ada@example.com", isAccepted: false }, withKeys],
    ["the account has no SRP verifier", { username: "ada@example.com" }, {}],
    [
      "the account cannot sign in with email",
      { username: "ada@example.com", authMethods: [AuthMethod.GOOGLE] },
      withKeys
    ]
  ])("should refuse with the same invalid credentials error when %s", async (_case, account, keyMaterial) => {
    // Setup
    const accounts = arrangeSignIn();
    if (account && keyMaterial) accounts.userStore.add(account, keyMaterial);

    // Action
    const result = accounts.passwordSignInService.loginGenServerPublicKey({
      email: "ada@example.com",
      clientPublicKey: "c"
    });

    // Assert
    await expect(result).rejects.toEqual(new RuleViolationError({ message: "Invalid credentials" }));
  });

  test("should refuse while email sign-in is disabled unless the user administers an org", async () => {
    // Setup
    const accounts = arrangeSignIn({ enabledLoginMethods: [LoginMethod.GOOGLE] });
    const member = accounts.userStore.add({ username: "member@example.com" }, { salt: "salt", verifier: "00ff" });
    const admin = accounts.userStore.add({ username: "admin@example.com" }, { salt: "salt", verifier: "00ff" });
    const org = accounts.addOrg();
    await accounts.addMember(org.id, member.id);
    await accounts.addMember(org.id, admin.id, { role: OrgMembershipRole.Admin });

    // Action
    const refused = await accounts.passwordSignInService
      .loginGenServerPublicKey({ email: "member@example.com", clientPublicKey: "c" })
      .catch((error: unknown) => error);
    const allowed = await accounts.passwordSignInService.loginGenServerPublicKey({
      email: "admin@example.com",
      clientPublicKey: "c"
    });

    // Assert
    expect(refused).toEqual(new RuleViolationError({ message: "Login with email is disabled by administrator." }));
    expect(allowed.salt).toBe("salt");
  });
});

describe("PasswordSignInService.login", () => {
  test("should issue a session for the right password and reset the failed attempts", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = await passwordUser(accounts);
    await accounts.userStore.incrementFailedPasswordAttempts(user.id);

    // Action
    const { tokens, user: signedIn } = await accounts.passwordSignInService.login({
      email: " Ada@Example.com ",
      password: "correct horse",
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0"
    });

    // Assert
    expect(signedIn.id).toBe(user.id);
    expect(claimsOf(tokens.accessToken)).toMatchObject({
      authTokenType: AuthTokenType.ACCESS_TOKEN,
      userId: user.id,
      authMethod: AuthMethod.EMAIL
    });
    expect(claimsOf(tokens.refreshToken)).toMatchObject({ authTokenType: AuthTokenType.REFRESH_TOKEN });
    expect(accounts.userStore.row(user.id)?.consecutiveFailedPasswordAttempts).toBe(0);
  });

  test("should count a wrong password and refuse it as invalid credentials", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = await passwordUser(accounts);

    // Action
    const result = accounts.passwordSignInService.login({
      email: "ada@example.com",
      password: "wrong",
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0"
    });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Invalid credentials" }));
    expect(accounts.userStore.row(user.id)?.consecutiveFailedPasswordAttempts).toBe(1);
  });

  test("should refuse an unknown user and an account without a password alike", async () => {
    // Setup
    const accounts = arrangeSignIn();
    accounts.userStore.add({ username: "social@example.com", authMethods: [AuthMethod.GOOGLE] });
    const signIn = (email: string) =>
      accounts.passwordSignInService.login({ email, password: "x", ip: "10.0.0.1", userAgent: "Mozilla/5.0" });

    // Action
    const unknown = await signIn("nobody@example.com").catch((error: unknown) => error);
    const social = await signIn("social@example.com").catch((error: unknown) => error);

    // Assert
    expect(unknown).toEqual(new RuleViolationError({ message: "Invalid credentials" }));
    expect(social).toEqual(new RuleViolationError({ message: "Invalid credentials" }));
  });

  test("should leave the typed email out of the log and the sign-in metric when it fails", async () => {
    // Setup
    const accounts = arrangeSignIn();
    accounts.userStore.add({ username: "social@example.com", authMethods: [AuthMethod.GOOGLE] });
    vi.mocked(logger.error).mockClear();
    vi.mocked(recordUserSignInAttempt).mockClear();
    const signIn = (email: string) =>
      accounts.passwordSignInService.login({ email, password: "x", ip: "10.0.0.1", userAgent: "Mozilla/5.0" });

    // Action
    await signIn("nobody@example.com").catch(() => undefined);
    await signIn("social@example.com").catch(() => undefined);

    // Assert
    const logged = JSON.stringify(vi.mocked(logger.error).mock.calls);
    const recorded = JSON.stringify(vi.mocked(recordUserSignInAttempt).mock.calls);
    expect(recordUserSignInAttempt).toHaveBeenCalledTimes(2);
    for (const email of ["nobody@example.com", "social@example.com"]) {
      expect(logged).not.toContain(email);
      expect(recorded).not.toContain(email);
    }
  });

  test("should refuse while email sign-in is disabled for a user who administers no org", async () => {
    // Setup
    const accounts = arrangeSignIn({ enabledLoginMethods: [LoginMethod.GOOGLE] });
    await passwordUser(accounts);

    // Action
    const result = accounts.passwordSignInService.login({
      email: "ada@example.com",
      password: "correct horse",
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0"
    });

    // Assert
    await expect(result).rejects.toThrow("Invalid credentials");
  });
});
