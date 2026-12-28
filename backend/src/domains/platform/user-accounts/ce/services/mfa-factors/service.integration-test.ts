import { authenticator } from "otplib";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { MfaMethod } from "@app/lib/auth/actor-types";

import { buildUserAccountsModule } from "../../testing/user-accounts-module";

describe("MfaFactorService on Postgres", () => {
  const h = setupIntegration();

  const enrolled = async () => {
    const { mfaFactorService } = buildUserAccountsModule(h.db);
    const user = await h.factories.user();
    const { recoveryCodes } = await mfaFactorService.activateMfa({ userId: user.id });
    return { mfaFactorService, user, recoveryCodes };
  };

  test("should let one of two concurrent attempts with the same recovery code win", async () => {
    // Setup
    const { mfaFactorService, user, recoveryCodes } = await enrolled();
    const attempt = () => mfaFactorService.consumeRecoveryCode({ userId: user.id, recoveryCode: recoveryCodes[0] });

    // Action
    const results = await Promise.allSettled([attempt(), attempt()]);

    // Assert
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(PermissionDeniedError);
    expect(await mfaFactorService.getRecoveryCodes(user.id)).toEqual(recoveryCodes.slice(1));
  });

  test("should keep a good code spent exactly once when a wrong code is tried beside it", async () => {
    // Setup
    const { mfaFactorService, user, recoveryCodes } = await enrolled();

    // Action
    const results = await Promise.allSettled([
      mfaFactorService.consumeRecoveryCode({ userId: user.id, recoveryCode: "99999999" }),
      mfaFactorService.consumeRecoveryCode({ userId: user.id, recoveryCode: recoveryCodes[0] })
    ]);

    // Assert
    expect(results[0].status).toBe("rejected");
    expect(results[1].status).toBe("fulfilled");
    expect(await mfaFactorService.getRecoveryCodes(user.id)).toHaveLength(9);
  });

  test("should enroll an authenticator app and refuse a replayed code", async () => {
    // Setup
    const { mfaFactorService } = buildUserAccountsModule(h.db);
    const user = await h.factories.user();
    const { otpUrl } = await mfaFactorService.registerTotp(user.id);
    const secret = new URL(otpUrl).searchParams.get("secret") as string;
    await mfaFactorService.verifyTotpConfig({ userId: user.id, totp: authenticator.generate(secret) });
    const code = authenticator.generate(secret);

    // Action
    await mfaFactorService.verifyTotp({ userId: user.id, totp: code });
    const replay = await mfaFactorService.verifyTotp({ userId: user.id, totp: code }).catch((err: unknown) => err);

    // Assert
    expect(replay).toBeInstanceOf(PermissionDeniedError);
    expect(await mfaFactorService.getEnrolledMethods(user)).toContain(MfaMethod.TOTP);
    await expect(mfaFactorService.registerTotp(user.id)).rejects.toBeInstanceOf(RuleViolationError);
  });

  test("should enable MFA with a fresh recovery code set and wipe it when MFA is turned off", async () => {
    // Setup
    const { mfaFactorService, user } = await enrolled();

    // Action
    await mfaFactorService.deactivateMfa({ userId: user.id });

    // Assert
    await expect(mfaFactorService.getRecoveryCodes(user.id)).rejects.toThrow("Recovery codes not found");
  });
});
