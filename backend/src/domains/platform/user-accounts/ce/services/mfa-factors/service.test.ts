import { authenticator } from "otplib";
import { beforeAll, describe, expect, test, vi } from "vitest";

import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import {
  arrangeMfa,
  arrangeMfaScenario,
  ENFORCED_ORG_ID,
  orgMfaSettings,
  totpCodeFromUrl
} from "../../testing/arrange-mfa";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

const arrangeEnrolledTotp = async () => {
  const arranged = arrangeMfa();
  const user = arranged.addUser();
  const { otpUrl } = await arranged.mfaFactorService.registerTotp(user.id);
  await arranged.mfaFactorService.verifyTotpConfig({ userId: user.id, totp: totpCodeFromUrl(otpUrl) });
  return { ...arranged, user, otpUrl };
};

describe("MfaFactorService.getEnrolledMethods", () => {
  test("lists the set-up methods strongest first", async () => {
    const { mfaFactorService, user } = await arrangeMfaScenario({ hasTotp: true, passkeyCount: 2 });

    await expect(mfaFactorService.getEnrolledMethods({ id: user.id, email: "user@example.com" })).resolves.toEqual([
      MfaMethod.WEBAUTHN,
      MfaMethod.TOTP,
      MfaMethod.EMAIL
    ]);
  });

  test("leaves out email without SMTP or without an address", async () => {
    const withoutSmtp = await arrangeMfaScenario({ hasTotp: true, smtp: false });
    await expect(
      withoutSmtp.mfaFactorService.getEnrolledMethods({ id: withoutSmtp.user.id, email: "user@example.com" })
    ).resolves.toEqual([MfaMethod.TOTP]);

    const withoutAddress = await arrangeMfaScenario({ hasTotp: true });
    await expect(
      withoutAddress.mfaFactorService.getEnrolledMethods({ id: withoutAddress.user.id, email: null })
    ).resolves.toEqual([MfaMethod.TOTP]);
  });

  test("does not count an authenticator app that was never verified", async () => {
    const arranged = arrangeMfa({ smtp: false });
    const user = arranged.addUser();
    await arranged.mfaFactorService.registerTotp(user.id);

    await expect(arranged.mfaFactorService.getEnrolledMethods(user)).resolves.toEqual([]);
  });
});

describe("MfaFactorService.isStepUpRequired", () => {
  test("holds for a user with MFA enabled, whatever their orgs say", async () => {
    const { mfaFactorService, user } = await arrangeMfaScenario({ userRow: { isMfaEnabled: true } });

    await expect(mfaFactorService.isStepUpRequired(user.id)).resolves.toBe(true);
  });

  test("holds when a root org the user belongs to enforces MFA", async () => {
    const { mfaFactorService, user } = await arrangeMfaScenario({
      memberOrgIds: ["sub-org"],
      orgs: [
        { id: "sub-org", rootOrgId: ENFORCED_ORG_ID, enforceMfa: false },
        { id: ENFORCED_ORG_ID, enforceMfa: true }
      ]
    });

    await expect(mfaFactorService.isStepUpRequired(user.id)).resolves.toBe(true);
  });

  test("does not hold when no org the user belongs to enforces MFA", async () => {
    const { mfaFactorService, user } = await arrangeMfaScenario({
      memberOrgIds: ["sub-org"],
      orgs: [
        { id: "sub-org", rootOrgId: "root-org" },
        { id: "root-org", enforceMfa: false },
        { id: ENFORCED_ORG_ID, enforceMfa: true }
      ]
    });

    await expect(mfaFactorService.isStepUpRequired(user.id)).resolves.toBe(false);
  });
});

describe("MfaFactorService.resolveMethodAfterRemoval", () => {
  test("leaves the preference alone when the removed factor is not the selected one", async () => {
    const { mfaFactorService, user } = await arrangeMfaScenario({
      userRow: { selectedMfaMethod: MfaMethod.WEBAUTHN },
      passkeyCount: 1
    });

    await expect(mfaFactorService.resolveMethodAfterRemoval(user.id, MfaMethod.TOTP)).resolves.toBeNull();
  });

  test("hands the selection to a configured passkey rather than email", async () => {
    const { mfaFactorService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.TOTP },
      hasTotp: true,
      passkeyCount: 1
    });

    await expect(mfaFactorService.resolveMethodAfterRemoval(user.id, MfaMethod.TOTP)).resolves.toBe(MfaMethod.WEBAUTHN);
  });

  test("hands the selection to a configured authenticator when the last passkey goes", async () => {
    const { mfaFactorService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.WEBAUTHN },
      hasTotp: true
    });

    await expect(mfaFactorService.resolveMethodAfterRemoval(user.id, MfaMethod.WEBAUTHN)).resolves.toBe(MfaMethod.TOTP);
  });

  test("refuses the removal when MFA is enabled and nothing usable is left", async () => {
    const { mfaFactorService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.TOTP },
      hasTotp: true,
      smtp: false
    });

    await expect(mfaFactorService.resolveMethodAfterRemoval(user.id, MfaMethod.TOTP)).rejects.toBeInstanceOf(
      RuleViolationError
    );
  });

  test("does not treat email as usable without SMTP", async () => {
    const { mfaFactorService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.WEBAUTHN },
      passkeyCount: 1,
      smtp: false
    });

    await expect(mfaFactorService.resolveMethodAfterRemoval(user.id, MfaMethod.WEBAUTHN)).rejects.toBeInstanceOf(
      RuleViolationError
    );
  });

  test("resets to email when MFA is off and nothing else is configured", async () => {
    const { mfaFactorService, user } = await arrangeMfaScenario({
      userRow: { selectedMfaMethod: MfaMethod.TOTP },
      hasTotp: true,
      smtp: false
    });

    await expect(mfaFactorService.resolveMethodAfterRemoval(user.id, MfaMethod.TOTP)).resolves.toBe(MfaMethod.EMAIL);
  });
});

describe("MfaFactorService enabling and disabling MFA", () => {
  test("enabling with email hands back a fresh set of ten recovery codes", async () => {
    // Setup
    const { mfaFactorService, userStore, addUser } = arrangeMfa();
    const user = addUser();

    // Action
    const { recoveryCodes, user: saved } = await mfaFactorService.activateMfa({ userId: user.id });

    // Assert
    expect(recoveryCodes).toHaveLength(10);
    expect(new Set(recoveryCodes).size).toBe(10);
    expect(saved).toMatchObject({ isMfaEnabled: true, selectedMfaMethod: MfaMethod.EMAIL });
    expect(userStore.row(user.id)?.isMfaEnabled).toBe(true);
    await expect(mfaFactorService.getRecoveryCodes(user.id)).resolves.toEqual(recoveryCodes);
  });

  test("refuses to select a method the user has not set up", async () => {
    const { mfaFactorService, userStore, addUser } = arrangeMfa();
    const user = addUser();

    await expect(
      mfaFactorService.activateMfa({ userId: user.id, selectedMfaMethod: MfaMethod.TOTP })
    ).rejects.toBeInstanceOf(RuleViolationError);
    await expect(
      mfaFactorService.activateMfa({ userId: user.id, selectedMfaMethod: MfaMethod.WEBAUTHN })
    ).rejects.toBeInstanceOf(RuleViolationError);
    expect(userStore.row(user.id)?.isMfaEnabled).toBeFalsy();
    await expect(mfaFactorService.getRecoveryCodes(user.id)).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test("refuses email MFA when SMTP is not configured", async () => {
    const { mfaFactorService, addUser } = arrangeMfa({ smtp: false });
    const user = addUser();

    await expect(mfaFactorService.activateMfa({ userId: user.id })).rejects.toThrow(/SMTP is not configured/);
  });

  test("refuses to enable twice and keeps the first recovery codes", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();
    const { recoveryCodes } = await mfaFactorService.activateMfa({ userId: user.id });

    await expect(mfaFactorService.activateMfa({ userId: user.id })).rejects.toBeInstanceOf(RuleViolationError);

    await expect(mfaFactorService.getRecoveryCodes(user.id)).resolves.toEqual(recoveryCodes);
  });

  test("enables with a verified authenticator app", async () => {
    const { mfaFactorService, user } = await arrangeEnrolledTotp();

    const { user: saved } = await mfaFactorService.activateMfa({ userId: user.id, selectedMfaMethod: MfaMethod.TOTP });

    expect(saved.selectedMfaMethod).toBe(MfaMethod.TOTP);
  });

  test("disabling keeps the enrolled factors and wipes the recovery codes", async () => {
    // Setup
    const { mfaFactorService, totpFactorStore, user } = await arrangeEnrolledTotp();
    await mfaFactorService.activateMfa({ userId: user.id, selectedMfaMethod: MfaMethod.TOTP });

    // Action
    const saved = await mfaFactorService.deactivateMfa({ userId: user.id });

    // Assert
    expect(saved.isMfaEnabled).toBe(false);
    expect(await totpFactorStore.hasVerifiedFactor(user.id)).toBe(true);
    await expect(mfaFactorService.getRecoveryCodes(user.id)).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test("an org that enforces MFA keeps the user from turning it off", async () => {
    // Setup
    const { mfaFactorService, setEnforcingOrgs, userStore, addUser } = arrangeMfa();
    const user = addUser();
    await mfaFactorService.activateMfa({ userId: user.id });
    setEnforcingOrgs(user.id, [orgMfaSettings({ id: ENFORCED_ORG_ID, enforceMfa: true })]);

    // Action and assert
    await expect(mfaFactorService.deactivateMfa({ userId: user.id })).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(userStore.row(user.id)?.isMfaEnabled).toBe(true);
  });

  test("selects a configured method and refuses one that is not set up", async () => {
    const { mfaFactorService, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id);

    await expect(
      mfaFactorService.setSelectedMethod({ userId: user.id, selectedMfaMethod: MfaMethod.WEBAUTHN })
    ).resolves.toMatchObject({ selectedMfaMethod: MfaMethod.WEBAUTHN });
    await expect(
      mfaFactorService.setSelectedMethod({ userId: user.id, selectedMfaMethod: MfaMethod.TOTP })
    ).rejects.toBeInstanceOf(RuleViolationError);
  });
});

describe("MfaFactorService authenticator app", () => {
  test("registering hands back an otpauth URL for the user's account", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();

    const { otpUrl } = await mfaFactorService.registerTotp(user.id);

    expect(otpUrl).toMatch(/^otpauth:\/\/totp\//);
    expect(otpUrl).toContain("issuer=Infisical");
  });

  test("registering again before verifying shows the same secret", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();

    const first = await mfaFactorService.registerTotp(user.id);
    const second = await mfaFactorService.registerTotp(user.id);

    expect(new URL(second.otpUrl).searchParams.get("secret")).toBe(new URL(first.otpUrl).searchParams.get("secret"));
  });

  test("refuses to register once an authenticator is verified", async () => {
    const { mfaFactorService, user } = await arrangeEnrolledTotp();

    await expect(mfaFactorService.registerTotp(user.id)).rejects.toThrow("TOTP configuration for user already exists");
  });

  test("the config only reads as verified after the first code is confirmed", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();
    const { otpUrl } = await mfaFactorService.registerTotp(user.id);

    await expect(mfaFactorService.getTotpConfig(user.id)).rejects.toBeInstanceOf(RuleViolationError);
    await mfaFactorService.verifyTotpConfig({ userId: user.id, totp: totpCodeFromUrl(otpUrl) });

    await expect(mfaFactorService.getTotpConfig(user.id)).resolves.toEqual({ isVerified: true });
  });

  test("reads a missing config as not found", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();

    await expect(mfaFactorService.getTotpConfig(user.id)).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test("a wrong first code leaves the authenticator unverified", async () => {
    const { mfaFactorService, totpFactorStore, addUser } = arrangeMfa();
    const user = addUser();
    await mfaFactorService.registerTotp(user.id);

    await expect(mfaFactorService.verifyTotpConfig({ userId: user.id, totp: "000000" })).rejects.toThrow(
      "Invalid TOTP token"
    );
    expect(await totpFactorStore.hasVerifiedFactor(user.id)).toBe(false);
  });

  test("confirming twice is refused", async () => {
    const { mfaFactorService, user, otpUrl } = await arrangeEnrolledTotp();

    await expect(mfaFactorService.verifyTotpConfig({ userId: user.id, totp: totpCodeFromUrl(otpUrl) })).rejects.toThrow(
      "already been verified"
    );
  });

  test("verifying an unknown config is not found", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();

    await expect(mfaFactorService.verifyTotpConfig({ userId: user.id, totp: "123456" })).rejects.toBeInstanceOf(
      EntityNotFoundError
    );
    await expect(mfaFactorService.verifyTotp({ userId: user.id, totp: "123456" })).rejects.toBeInstanceOf(
      EntityNotFoundError
    );
  });

  test("accepts a current code once and refuses its replay", async () => {
    const { mfaFactorService, user, otpUrl } = await arrangeEnrolledTotp();
    const code = totpCodeFromUrl(otpUrl);

    await expect(mfaFactorService.verifyTotp({ userId: user.id, totp: code })).resolves.toBeUndefined();

    const error = await mfaFactorService.verifyTotp({ userId: user.id, totp: code }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect((error as PermissionDeniedError).message).toBe("Invalid TOTP");
  });

  // Sign-in enrollment submits the code that confirmed the authenticator straight to the org's MFA challenge, so the
  // user types one code instead of waiting for the next one.
  test("the code that confirmed enrollment still answers one challenge", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();
    const { otpUrl } = await mfaFactorService.registerTotp(user.id);
    const code = totpCodeFromUrl(otpUrl);

    await mfaFactorService.verifyTotpConfig({ userId: user.id, totp: code });

    await expect(mfaFactorService.verifyTotp({ userId: user.id, totp: code })).resolves.toBeUndefined();
    await expect(mfaFactorService.verifyTotp({ userId: user.id, totp: code })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
  });

  test("refuses a wrong code", async () => {
    const { mfaFactorService, user, otpUrl } = await arrangeEnrolledTotp();
    const secret = new URL(otpUrl).searchParams.get("secret") as string;
    const wrong = authenticator.generate(secret) === "000000" ? "000001" : "000000";

    await expect(mfaFactorService.verifyTotp({ userId: user.id, totp: wrong })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
  });

  test("refuses to verify with a config that was never confirmed", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();
    const { otpUrl } = await mfaFactorService.registerTotp(user.id);

    await expect(
      mfaFactorService.verifyTotp({ userId: user.id, totp: totpCodeFromUrl(otpUrl) })
    ).rejects.toBeInstanceOf(RuleViolationError);
  });

  test("removing it hands the selection back to email when MFA is off", async () => {
    const { mfaFactorService, userStore, totpFactorStore, user } = await arrangeEnrolledTotp();
    await mfaFactorService.setSelectedMethod({ userId: user.id, selectedMfaMethod: MfaMethod.TOTP });

    await mfaFactorService.deleteTotp(user.id);

    expect(await totpFactorStore.findByUser(user.id)).toBeNull();
    expect(userStore.row(user.id)?.selectedMfaMethod).toBe(MfaMethod.EMAIL);
  });

  test("removing the only usable factor is refused while MFA is on", async () => {
    const { mfaFactorService, totpFactorStore, addUser, addTotp } = arrangeMfa({ smtp: false });
    const user = addUser({ isMfaEnabled: true, selectedMfaMethod: MfaMethod.TOTP });
    await addTotp(user.id);

    await expect(mfaFactorService.deleteTotp(user.id)).rejects.toBeInstanceOf(RuleViolationError);
    expect(await totpFactorStore.hasVerifiedFactor(user.id)).toBe(true);
  });

  test("removing a missing config is not found", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();

    await expect(mfaFactorService.deleteTotp(user.id)).rejects.toBeInstanceOf(EntityNotFoundError);
  });
});

describe("MfaFactorService.removeFactor", () => {
  test("should delete the factor and select the replacement in one transaction", async () => {
    // Setup
    const { mfaFactorService, userStore, totpFactorStore, user } = await arrangeEnrolledTotp();
    await mfaFactorService.setSelectedMethod({ userId: user.id, selectedMfaMethod: MfaMethod.TOTP });
    const factor = await totpFactorStore.findByUser(user.id);

    // Action
    await mfaFactorService.removeFactor({
      userId: user.id,
      method: MfaMethod.TOTP,
      reselect: true,
      deleteFactor: (stores) => stores.totpFactorStore.delete(factor!)
    });

    // Assert
    expect(await totpFactorStore.findByUser(user.id)).toBeNull();
    expect(userStore.row(user.id)?.selectedMfaMethod).toBe(MfaMethod.EMAIL);
  });

  test("should leave the selection alone when told not to reselect", async () => {
    // Setup
    const { mfaFactorService, userStore, totpFactorStore, user } = await arrangeEnrolledTotp();
    await mfaFactorService.setSelectedMethod({ userId: user.id, selectedMfaMethod: MfaMethod.TOTP });
    const factor = await totpFactorStore.findByUser(user.id);

    // Action
    await mfaFactorService.removeFactor({
      userId: user.id,
      method: MfaMethod.TOTP,
      reselect: false,
      deleteFactor: (stores) => stores.totpFactorStore.delete(factor!)
    });

    // Assert
    expect(await totpFactorStore.findByUser(user.id)).toBeNull();
    expect(userStore.row(user.id)?.selectedMfaMethod).toBe(MfaMethod.TOTP);
  });

  test("should keep the factor when the selection fails to save", async () => {
    // Setup
    const { mfaFactorService, userStore, totpFactorStore, user } = await arrangeEnrolledTotp();
    await mfaFactorService.setSelectedMethod({ userId: user.id, selectedMfaMethod: MfaMethod.TOTP });
    const factor = await totpFactorStore.findByUser(user.id);
    vi.spyOn(userStore, "saveSelectedMfaMethod").mockRejectedValueOnce(new Error("write failed"));

    // Action
    const result = mfaFactorService.removeFactor({
      userId: user.id,
      method: MfaMethod.TOTP,
      reselect: true,
      deleteFactor: (stores) => stores.totpFactorStore.delete(factor!)
    });

    // Assert
    await expect(result).rejects.toThrow("write failed");
    expect(await totpFactorStore.hasVerifiedFactor(user.id)).toBe(true);
  });
});

describe("MfaFactorService recovery codes", () => {
  const arrangeWithCodes = async () => {
    const arranged = arrangeMfa();
    const user = arranged.addUser();
    const { recoveryCodes } = await arranged.mfaFactorService.activateMfa({ userId: user.id });
    return { ...arranged, user, recoveryCodes };
  };

  test("consumes exactly the matching code and keeps the rest", async () => {
    const { mfaFactorService, user, recoveryCodes } = await arrangeWithCodes();

    await mfaFactorService.consumeRecoveryCode({ userId: user.id, recoveryCode: recoveryCodes[1] });

    await expect(mfaFactorService.getRecoveryCodes(user.id)).resolves.toEqual(
      recoveryCodes.filter((_, index) => index !== 1)
    );
  });

  test("a code is good once", async () => {
    const { mfaFactorService, user, recoveryCodes } = await arrangeWithCodes();
    await mfaFactorService.consumeRecoveryCode({ userId: user.id, recoveryCode: recoveryCodes[0] });

    await expect(
      mfaFactorService.consumeRecoveryCode({ userId: user.id, recoveryCode: recoveryCodes[0] })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("rejects an unknown code without mutating the set", async () => {
    const { mfaFactorService, user, recoveryCodes } = await arrangeWithCodes();

    await expect(
      mfaFactorService.consumeRecoveryCode({ userId: user.id, recoveryCode: "99999999" })
    ).rejects.toBeInstanceOf(PermissionDeniedError);

    await expect(mfaFactorService.getRecoveryCodes(user.id)).resolves.toEqual(recoveryCodes);
  });

  test("reports a user with no set as not found", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();

    await expect(
      mfaFactorService.consumeRecoveryCode({ userId: user.id, recoveryCode: "11111111" })
    ).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(mfaFactorService.getRecoveryCodes(user.id)).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test("rotating mints a fresh set of ten and invalidates the old one", async () => {
    const { mfaFactorService, user, recoveryCodes } = await arrangeWithCodes();

    const rotated = await mfaFactorService.rotateRecoveryCodes({ userId: user.id });

    expect(rotated).toHaveLength(10);
    expect(new Set(rotated).size).toBe(10);
    await expect(
      mfaFactorService.consumeRecoveryCode({ userId: user.id, recoveryCode: recoveryCodes[0] })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(mfaFactorService.getRecoveryCodes(user.id)).resolves.toEqual(rotated);
  });

  test("has recovery codes once MFA is enabled", async () => {
    const { mfaFactorService, user } = await arrangeWithCodes();

    await expect(mfaFactorService.hasRecoveryCodes(user.id)).resolves.toBe(true);
  });

  test("has recovery codes while the account's own MFA setting is off, when a set exists", async () => {
    const { mfaFactorService, userStore, user } = await arrangeWithCodes();
    const stored = await userStore.findById(user.id);
    stored!.disableMfa();
    await userStore.saveMfaEnabled(stored!);

    await expect(mfaFactorService.hasRecoveryCodes(user.id)).resolves.toBe(true);
  });

  test("has no recovery codes without a set", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();

    await expect(mfaFactorService.hasRecoveryCodes(user.id)).resolves.toBe(false);
  });

  test("has no recovery codes once every code is spent", async () => {
    const { mfaFactorService, user, recoveryCodes } = await arrangeWithCodes();
    for (const recoveryCode of recoveryCodes) {
      // eslint-disable-next-line no-await-in-loop
      await mfaFactorService.consumeRecoveryCode({ userId: user.id, recoveryCode });
    }

    await expect(mfaFactorService.hasRecoveryCodes(user.id)).resolves.toBe(false);
  });

  test("refuses to rotate when MFA is disabled", async () => {
    const { mfaFactorService, recoveryCodeStore, addUser } = arrangeMfa();
    const user = addUser();

    await expect(mfaFactorService.rotateRecoveryCodes({ userId: user.id })).rejects.toThrow(/MFA is not enabled/);
    expect(await recoveryCodeStore.findByUser(user.id)).toBeNull();
  });
});
