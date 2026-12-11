import { createHmac } from "node:crypto";

import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { crypto } from "@app/lib/crypto/cryptography";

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

const hmac = (value: string) => createHmac("sha256", TEST_AUTH_SECRET).update(value).digest("hex");

const arrange = () => {
  const accessControl = buildAccessControl();
  const { orgPermissionService } = buildOrganizations(accessControl);
  const accounts = buildUserAccounts({ ...accessControl, orgPermissionService });
  const user = accounts.userStore.add();
  return { ...accounts, user };
};

describe("OneTimeTokenService", () => {
  test("should issue a six-digit code for a short-lived type and a hex token for a link", async () => {
    // Setup
    const { oneTimeTokenService, user } = arrange();

    // Action
    const code = await oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_MFA, userId: user.id });
    const link = await oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_PASSWORD_RESET, userId: user.id });

    // Assert
    expect(code).toMatch(/^\d{6}$/);
    expect(link).toMatch(/^[0-9a-f]{64}$/);
  });

  test("should store only the hash, and replace the user's earlier token of the same type and org", async () => {
    // Setup
    const { oneTimeTokenService, oneTimeTokenStore, user } = arrange();
    const key = { type: TokenType.TOKEN_EMAIL_ORG_INVITATION, userId: user.id, orgId: "org-1" };
    const first = await oneTimeTokenService.issue(key);

    // Action
    const second = await oneTimeTokenService.issue(key);

    // Assert
    const stored = await oneTimeTokenStore.find({ ...key });
    expect(stored?.tokenHash).not.toBe(second);
    expect(oneTimeTokenStore.count()).toBe(1);
    await expect(oneTimeTokenService.consume({ ...key, code: first })).rejects.toThrow("Invalid token");
    await expect(oneTimeTokenService.consume({ ...key, code: second })).resolves.toMatchObject({ userId: user.id });
  });

  test("should keep tokens for different orgs apart", async () => {
    // Setup
    const { oneTimeTokenService, user } = arrange();
    const type = TokenType.TOKEN_EMAIL_ORG_INVITATION;
    const forA = await oneTimeTokenService.issue({ type, userId: user.id, orgId: "org-a" });
    await oneTimeTokenService.issue({ type, userId: user.id, orgId: "org-b" });

    // Action
    const wrongOrg = oneTimeTokenService.consume({ type, userId: user.id, orgId: "org-b", code: forA });

    // Assert
    await expect(wrongOrg).rejects.toThrow("Invalid token");
    await expect(
      oneTimeTokenService.consume({ type, userId: user.id, orgId: "org-a", code: forA })
    ).resolves.toBeDefined();
  });

  test("should delete the token once consumed, so a code works once", async () => {
    // Setup
    const { oneTimeTokenService, oneTimeTokenStore, user } = arrange();
    const key = { type: TokenType.TOKEN_EMAIL_VERIFICATION, userId: user.id };
    const code = await oneTimeTokenService.issue(key);

    // Action
    await oneTimeTokenService.consume({ ...key, code });
    const again = oneTimeTokenService.consume({ ...key, code });

    // Assert
    await expect(again).rejects.toBeInstanceOf(RuleViolationError);
    expect(oneTimeTokenStore.count()).toBe(0);
  });

  test("should use up a try on a wrong code and delete the token on the last one", async () => {
    // Setup
    const { oneTimeTokenService, oneTimeTokenStore, user } = arrange();
    const key = { type: TokenType.TOKEN_EMAIL_MFA, userId: user.id };
    const code = await oneTimeTokenService.issue(key);

    // Action
    await expect(oneTimeTokenService.consume({ ...key, code: "000000" })).rejects.toThrow("Invalid token");
    const afterOne = await oneTimeTokenStore.find({ ...key, orgId: null });
    await expect(oneTimeTokenService.consume({ ...key, code: "000000" })).rejects.toThrow("Invalid token");
    await expect(oneTimeTokenService.consume({ ...key, code: "000000" })).rejects.toThrow("Invalid token");

    // Assert
    expect(afterOne?.toJSON().triesLeft).toBe(2);
    expect(oneTimeTokenStore.count()).toBe(0);
    await expect(oneTimeTokenService.consume({ ...key, code })).rejects.toThrow("Invalid token");
  });

  test("should not count tries for a type without a limit", async () => {
    // Setup
    const { oneTimeTokenService, user } = arrange();
    const key = { type: TokenType.TOKEN_EMAIL_PASSWORD_RESET, userId: user.id };
    const code = await oneTimeTokenService.issue(key);

    // Action
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      await expect(oneTimeTokenService.consume({ ...key, code: "wrong" })).rejects.toThrow("Invalid token");
    }

    // Assert
    await expect(oneTimeTokenService.consume({ ...key, code })).resolves.toBeDefined();
  });

  test("should refuse and delete an expired token, even with the right code", async () => {
    // Setup
    const { oneTimeTokenService, oneTimeTokenStore, user } = arrange();
    const key = { type: TokenType.TOKEN_USER_UNLOCK, userId: user.id };
    const code = await oneTimeTokenService.issue(key);
    oneTimeTokenStore.expire({ ...key, orgId: null });

    // Action
    const result = oneTimeTokenService.consume({ ...key, code });

    // Assert
    await expect(result).rejects.toThrow("Invalid token");
    expect(oneTimeTokenStore.count()).toBe(0);
  });

  test("should issue tokens for many users, each consumable with its own code", async () => {
    // Setup
    const { oneTimeTokenService, userStore } = arrange();
    const users = [userStore.add(), userStore.add()];
    const type = TokenType.TOKEN_EMAIL_ORG_INVITATION;

    // Action
    const issued = await oneTimeTokenService.issueMany(users.map((u) => ({ type, userId: u.id, orgId: "org-1" })));

    // Assert
    expect(issued.map((i) => i.userId)).toEqual(users.map((u) => u.id));
    await Promise.all(
      issued.map(({ userId, orgId, token }) =>
        expect(oneTimeTokenService.consume({ type, userId, orgId, code: token })).resolves.toBeDefined()
      )
    );
  });
});

describe("OneTimeTokenService email signup codes", () => {
  const email = "otp-test@example.com";

  afterEach(() => {
    vi.useRealTimers();
  });

  test("should store a six-digit code's HMAC with 3 tries under the frozen key and TTL", async () => {
    // Setup
    const { oneTimeTokenService, keyStore } = arrange();

    // Action
    const code = await oneTimeTokenService.issueEmailSignupOtp(hmac(email));

    // Assert
    const key = KeyStorePrefixes.EmailSignupOtpHash(hmac(email));
    const stored = JSON.parse((await keyStore.getItem(key)) as string) as { tokenHash: string; triesLeft: number };
    expect(code).toMatch(/^\d{6}$/);
    expect(stored).toMatchObject({ tokenHash: hmac(code), triesLeft: 3 });
    expect(await keyStore.ttl(key)).toBe(300);
  });

  test("should accept the code once and then delete it", async () => {
    // Setup
    const { oneTimeTokenService } = arrange();
    const code = await oneTimeTokenService.issueEmailSignupOtp(hmac(email));

    // Action
    await oneTimeTokenService.consumeEmailSignupOtp(email, code);
    const again = oneTimeTokenService.consumeEmailSignupOtp(email, code);

    // Assert
    await expect(again).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(again).rejects.toMatchObject({ name: "InvalidToken", message: "Invalid token" });
  });

  test("should use up tries on wrong codes and delete the code on the last one", async () => {
    // Setup
    const { oneTimeTokenService, keyStore } = arrange();
    const code = await oneTimeTokenService.issueEmailSignupOtp(hmac(email));
    const key = KeyStorePrefixes.EmailSignupOtpHash(hmac(email));
    const wrong = code === "000000" ? "111111" : "000000";

    // Action
    await expect(oneTimeTokenService.consumeEmailSignupOtp(email, wrong)).rejects.toThrow("Invalid token");
    const afterOne = JSON.parse((await keyStore.getItem(key)) as string) as { triesLeft: number };
    await expect(oneTimeTokenService.consumeEmailSignupOtp(email, wrong)).rejects.toThrow("Invalid token");
    await expect(oneTimeTokenService.consumeEmailSignupOtp(email, wrong)).rejects.toThrow("Invalid token");

    // Assert
    expect(afterOne.triesLeft).toBe(2);
    expect(await keyStore.getItem(key)).toBeNull();
    await expect(oneTimeTokenService.consumeEmailSignupOtp(email, code)).rejects.toThrow("Invalid token");
  });

  test("should refuse and delete an expired code", async () => {
    // Setup
    vi.useFakeTimers({ toFake: ["Date"] });
    const { oneTimeTokenService, keyStore } = arrange();
    const code = await oneTimeTokenService.issueEmailSignupOtp(hmac(email));
    vi.setSystemTime(Date.now() + 301_000);

    // Action
    const result = oneTimeTokenService.consumeEmailSignupOtp(email, code);

    // Assert
    await expect(result).rejects.toThrow("Invalid token");
    expect(await keyStore.getItemPrimary(KeyStorePrefixes.EmailSignupOtpHash(hmac(email)))).toBeNull();
  });

  test("should release the lock when the code is refused", async () => {
    // Setup
    const { oneTimeTokenService, keyStore } = arrange();
    const release = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(keyStore, "acquireLock").mockResolvedValue({ release } as never);

    // Action
    const result = oneTimeTokenService.consumeEmailSignupOtp(email, "123456");

    // Assert
    await expect(result).rejects.toThrow("Invalid token");
    expect(release).toHaveBeenCalledOnce();
  });
});
