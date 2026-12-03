import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { authLoginServiceFactory } from "./auth-login-service";
import { ProviderAuthResult } from "./auth-type";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({
    SITE_URL: "https://app.example.com",
    AUTH_SECRET: "test-secret-for-auth-login-unit-tests",
    JWT_AUTH_LIFETIME: "1h",
    JWT_REFRESH_LIFETIME: "1d",
    JWT_SIGNUP_LIFETIME: "15m"
  })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

type TDeps = Parameters<typeof authLoginServiceFactory>[0];

// What the sign-in ends in: a session only for an accepted account with a verified alias.
const issueProviderSession = vi.fn(
  async ({ user, isEmailVerified }: { user: { isAccepted?: boolean | null }; isEmailVerified: boolean }) =>
    user.isAccepted && isEmailVerified
      ? { result: ProviderAuthResult.SESSION, tokens: { access: "a", refresh: "r" }, audits: [] }
      : { result: ProviderAuthResult.SIGNUP_REQUIRED, signupToken: "s", audits: [] }
);

const googleLogin = {
  email: "alice@mailinator.com",
  firstName: "Alice",
  authMethod: AuthMethod.GOOGLE,
  providerUserId: "google-1",
  isEmailVerifiedByProvider: true,
  ip: "127.0.0.1",
  userAgent: "test"
};

const existingAccount = ({
  username = "alice@corp.com",
  storedEmail = username,
  alias
}: {
  username?: string;
  storedEmail?: string | null;
  alias?: { email: string; isEmailVerified: boolean };
}) => {
  const user = {
    id: "user-1",
    username,
    email: storedEmail,
    isAccepted: true,
    isEmailVerified: true,
    authMethods: [AuthMethod.GOOGLE]
  };
  const aliasRow = alias && {
    id: "alias-1",
    userId: "user-1",
    emails: [alias.email],
    isEmailVerified: alias.isEmailVerified
  };
  const userDAL = {
    findById: vi.fn().mockResolvedValue(user),
    findOne: vi.fn().mockResolvedValue(aliasRow ? undefined : user),
    updateById: vi.fn(async (_id: string, data: object) => ({ ...user, ...data })),
    transaction: vi.fn(async (cb: (tx: object) => unknown) => cb({}))
  };
  const userAliasDAL = {
    findOne: vi.fn().mockResolvedValue(aliasRow),
    create: vi.fn(async (data: object) => ({ id: "alias-1", ...data })),
    updateById: vi.fn(async (_id: string, data: object) => ({ ...aliasRow, ...data }))
  };
  const smtpService = { sendMail: vi.fn() };
  const service = authLoginServiceFactory({
    userDAL,
    userAliasDAL,
    smtpService,
    oneTimeTokenService: { issue: vi.fn().mockResolvedValue("123456") },
    signInService: { issueProviderSession },
    instanceConfigService: new FakeInstanceConfigService()
  } as unknown as TDeps);

  return { service, userDAL, userAliasDAL, smtpService };
};

describe("oauth2Login", () => {
  beforeAll(async () => {
    vi.stubEnv("FIPS_ENABLED", "false");
    await crypto.initialize(async () => null);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  test("refuses to create an account on a disposable email domain", async () => {
    const userDAL = { findOne: vi.fn().mockResolvedValue(undefined), transaction: vi.fn() };
    const service = authLoginServiceFactory({
      userDAL,
      userAliasDAL: { findOne: vi.fn().mockResolvedValue(undefined) },
      instanceConfigService: new FakeInstanceConfigService()
    } as unknown as TDeps);

    await expect(service.oauth2Login(googleLogin)).rejects.toThrow(
      "Email address 'alice@mailinator.com' is from a disposable email provider. Sign in with an account that uses a different email address."
    );
    expect(userDAL.transaction).not.toHaveBeenCalled();
  });

  test("keeps the account's email when the provider now asserts a disposable address", async () => {
    const { service, userDAL, userAliasDAL } = existingAccount({
      alias: { email: "alice@corp.com", isEmailVerified: true }
    });

    const login = await service.oauth2Login(googleLogin);

    expect(login.result).toBe(ProviderAuthResult.SESSION);
    expect(login.user.email).toBe("alice@corp.com");
    expect(userDAL.updateById).not.toHaveBeenCalled();
    expect(userAliasDAL.updateById).not.toHaveBeenCalled();
  });

  test("sends a code to the account's email when an unverified alias asserts a disposable address", async () => {
    const { service, userAliasDAL, smtpService } = existingAccount({
      alias: { email: "alice@mailinator.com", isEmailVerified: false }
    });

    const login = await service.oauth2Login(googleLogin);

    expect(login.result).toBe(ProviderAuthResult.SIGNUP_REQUIRED);
    expect(userAliasDAL.updateById).not.toHaveBeenCalled();
    expect(smtpService.sendMail).toHaveBeenCalledWith(expect.objectContaining({ recipients: ["alice@corp.com"] }));
  });

  test.each(["alice@mailinator.com", "Alice@Mailinator.com", null])(
    "signs in an existing account on a disposable domain whose stored email is %s",
    async (storedEmail) => {
      const { service, userAliasDAL, smtpService } = existingAccount({ username: "alice@mailinator.com", storedEmail });

      const login = await service.oauth2Login(googleLogin);

      expect(login.result).toBe(ProviderAuthResult.SESSION);
      expect(userAliasDAL.create).toHaveBeenCalledWith(expect.objectContaining({ isEmailVerified: true }));
      expect(smtpService.sendMail).not.toHaveBeenCalled();
    }
  );
});
