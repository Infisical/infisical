import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, UnauthorizedError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { authAttemptCounter } from "@app/lib/telemetry/metrics";

import { authLoginServiceFactory } from "./auth-login-service";
import { ProviderAuthResult } from "./auth-type";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({
    SITE_URL: "https://app.example.com",
    AUTH_SECRET: "test-secret-for-auth-login-unit-tests",
    JWT_AUTH_LIFETIME: "1h",
    JWT_REFRESH_LIFETIME: "1d",
    JWT_SIGNUP_LIFETIME: "15m",
    OTEL_TELEMETRY_COLLECTION_ENABLED: true
  })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

type TDeps = Parameters<typeof authLoginServiceFactory>[0];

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
    tokenService: {
      createTokenForUser: vi.fn().mockResolvedValue("123456"),
      getUserTokenSession: vi.fn().mockResolvedValue({ id: "session-1", accessVersion: 1, refreshVersion: 1 })
    },
    mfaLockoutService: { clearRecentMfaAuth: vi.fn() },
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

describe("loginGenServerPublicKey", () => {
  const srpUser = {
    userId: "user-1",
    username: "alice@corp.com",
    isAccepted: true,
    salt: "salt",
    verifier: "verifier",
    authMethods: [AuthMethod.EMAIL]
  };

  const serviceFor = (
    user: Partial<typeof srpUser> | undefined,
    { enabledLoginMethods = null as string[] | null, isOrgAdmin = false } = {}
  ) =>
    authLoginServiceFactory({
      userDAL: { findUserEncKeyByUsername: vi.fn().mockResolvedValue(user ? [{ ...srpUser, ...user }] : []) },
      orgDAL: { findAllOrgsByUserId: vi.fn().mockResolvedValue([{ userRole: isOrgAdmin ? "admin" : "member" }]) },
      instanceConfigService: new FakeInstanceConfigService({ settings: { enabledLoginMethods } })
    } as unknown as TDeps);

  const login1 = { email: "alice@corp.com", clientPublicKey: "client-public-key" };

  test.each([
    ["no account has the email", undefined],
    ["the account has not been accepted", { isAccepted: false }],
    ["the account has no SRP verifier", { salt: undefined, verifier: undefined }],
    ["the account cannot sign in with email", { authMethods: [AuthMethod.GOOGLE] }]
  ])("refuses with the same 400 when %s", async (_case, user) => {
    const error = await serviceFor(user)
      .loginGenServerPublicKey(login1)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as Error).message).toBe("Invalid credentials");
  });

  test("tells a non-admin that email login is disabled", async () => {
    const error = await serviceFor({}, { enabledLoginMethods: ["google"] })
      .loginGenServerPublicKey(login1)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as Error).message).toBe("Login with email is disabled by administrator.");
  });
});

describe("verifyMfaToken", () => {
  beforeAll(async () => {
    vi.stubEnv("FIPS_ENABLED", "false");
    await crypto.initialize(async () => null);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  const verifyRecoveryCode = (service: ReturnType<typeof authLoginServiceFactory>) =>
    service.verifyMfaToken({
      userId: "user-1",
      mfaToken: "recovery-code",
      mfaMethod: MfaMethod.EMAIL,
      allowedMfaMethods: [MfaMethod.EMAIL],
      mfaJwtToken: crypto.jwt().sign({ authMethod: AuthMethod.EMAIL }, "test-secret-for-auth-login-unit-tests"),
      ip: "127.0.0.1",
      userAgent: "test",
      isRecoveryCode: true
    });

  const serviceWith = (findById: ReturnType<typeof vi.fn>) => {
    const smtpService = { sendMail: vi.fn().mockResolvedValue(undefined) };
    const service = authLoginServiceFactory({
      userDAL: { findById },
      smtpService,
      tokenService: {
        getUserTokenSession: vi.fn().mockResolvedValue({ id: "session-1", accessVersion: 1, refreshVersion: 1 })
      },
      mfaRecoveryCodeService: { verifyAndConsumeRecoveryCode: vi.fn().mockResolvedValue(undefined) },
      mfaLockoutService: {
        handleFailedMfaAttempt: vi.fn(),
        resetMfaLockStatus: vi.fn(),
        recordRecentMfaAuth: vi.fn(),
        clearRecentMfaAuth: vi.fn()
      },
      instanceConfigService: new FakeInstanceConfigService()
    } as unknown as TDeps);
    return { service, smtpService };
  };

  test("refuses with a 401 when the account was deleted after the first login step", async () => {
    const { service } = serviceWith(vi.fn().mockResolvedValue(undefined));

    await expect(verifyRecoveryCode(service)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test("refuses with a 401 when the account is deleted while the code is verified", async () => {
    const { service } = serviceWith(
      vi.fn().mockResolvedValueOnce({ id: "user-1", email: "old@corp.com" }).mockResolvedValueOnce(undefined)
    );

    await expect(verifyRecoveryCode(service)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test("sends the recovery code alert to the email the account has after the code is verified", async () => {
    const { service, smtpService } = serviceWith(
      vi
        .fn()
        .mockResolvedValueOnce({ id: "user-1", email: "old@corp.com" })
        .mockResolvedValueOnce({ id: "user-1", email: "new@corp.com" })
    );

    const { user } = await verifyRecoveryCode(service);

    expect(smtpService.sendMail).toHaveBeenCalledWith(expect.objectContaining({ recipients: ["new@corp.com"] }));
    expect(user.email).toBe("new@corp.com");
  });
});

describe("login", () => {
  test("leaves the typed email out of the log and the metrics when no user has it", async () => {
    const countAttempt = vi.spyOn(authAttemptCounter, "add");
    const service = authLoginServiceFactory({
      userDAL: { findOne: vi.fn().mockResolvedValue(undefined) },
      instanceConfigService: new FakeInstanceConfigService()
    } as unknown as TDeps);

    await expect(
      service.login({ email: "nobody@example.com", password: "x", ip: "127.0.0.1", userAgent: "test" })
    ).rejects.toThrow("Invalid credentials");
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain("nobody@example.com");
    expect(countAttempt).toHaveBeenCalled();
    expect(JSON.stringify(countAttempt.mock.calls)).not.toContain("nobody@example.com");
  });
});
