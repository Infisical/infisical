import { randomUUID } from "node:crypto";

import { TUsersInsert } from "@app/db/schemas";
import { MfaMethod } from "@app/lib/auth/actor-types";

import { RecoveryCodeSet, TRecoveryCodeCipher } from "../models/recovery-code-set";
import { TRecoveryCodeStore, TTotpFactorStore, TUserStore, TWebAuthnCredentialStore } from "../services/dependencies";
import { InMemoryRecoveryCodeStore } from "./in-memory-recovery-code-store";
import { InMemoryTotpFactorStore } from "./in-memory-totp-factor-store";
import { InMemoryUserStore } from "./in-memory-user-store";
import { InMemoryWebAuthnCredentialStore } from "./in-memory-webauthn-credential-store";

// Factors hang off users, so each backend creates its own.
export type TMfaStoreFixture = {
  userStore: TUserStore;
  totpFactorStore: TTotpFactorStore;
  webAuthnCredentialStore: TWebAuthnCredentialStore;
  recoveryCodeStore: TRecoveryCodeStore;
  newUser: (overrides?: Partial<TUsersInsert>) => Promise<string>;
};

export const inMemoryMfaStoreFixture = async (): Promise<TMfaStoreFixture> => {
  const userStore = new InMemoryUserStore();
  return {
    userStore,
    totpFactorStore: new InMemoryTotpFactorStore(),
    webAuthnCredentialStore: new InMemoryWebAuthnCredentialStore(),
    recoveryCodeStore: new InMemoryRecoveryCodeStore(),
    newUser: async (overrides) => userStore.add(overrides).id
  };
};

const cipher: TRecoveryCodeCipher = {
  encrypt: (plainText) => Buffer.from(plainText.toString("base64")),
  decrypt: async (cipherText) => Buffer.from(cipherText.toString(), "base64")
};

const passkey = (userId: string, overrides: Partial<{ credentialId: string; name: string }> = {}) => ({
  userId,
  credentialId: overrides.credentialId ?? `credential-${randomUUID()}`,
  publicKey: "public-key",
  counter: 1,
  transports: ["internal", "usb"],
  name: overrides.name ?? "Passkey"
});

export const describeMfaStoreContract = (name: string, setup: () => Promise<TMfaStoreFixture>) => {
  describe(`User MFA writes contract: ${name}`, () => {
    test("should save the activation and leave the rest of the row alone", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ hashedPassword: "hash" });
      const user = await userStore.findById(userId);
      user!.enableMfa(MfaMethod.TOTP);

      // Action
      const saved = await userStore.saveMfaActivation(user!);

      // Assert
      expect(saved.toJSON()).toMatchObject({ isMfaEnabled: true, selectedMfaMethod: MfaMethod.TOTP });
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        isMfaEnabled: true,
        selectedMfaMethod: MfaMethod.TOTP,
        hashedPassword: "hash"
      });
    });

    test("should save the enabled flag alone and the selected method alone", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ isMfaEnabled: true, selectedMfaMethod: MfaMethod.EMAIL });
      const user = await userStore.findById(userId);
      user!.disableMfa();
      await userStore.saveMfaEnabled(user!);
      const reread = await userStore.findById(userId);
      reread!.selectMfaMethod(MfaMethod.WEBAUTHN);

      // Action
      await userStore.saveSelectedMfaMethod(reread!);

      // Assert
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        isMfaEnabled: false,
        selectedMfaMethod: MfaMethod.WEBAUTHN
      });
    });

    test("should count failed attempts one at a time and report a missing user as null", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser();

      // Action
      const first = await userStore.incrementFailedMfaAttempts(userId);
      const second = await userStore.incrementFailedMfaAttempts(userId);
      const missing = await userStore.incrementFailedMfaAttempts(randomUUID());

      // Assert
      expect(first!.consecutiveFailedMfaAttempts).toBe(1);
      expect(second!.consecutiveFailedMfaAttempts).toBe(2);
      expect(missing).toBeNull();
    });

    test("should save a lock, then reset the failures but keep a permanent lock", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser();
      for (let attempt = 0; attempt < 20; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        await userStore.incrementFailedMfaAttempts(userId);
      }
      const user = (await userStore.findById(userId))!;
      expect(user.escalateMfaLock()).toBe(true);

      // Action
      await userStore.saveMfaLock(user);
      await userStore.resetMfaFailures(userId);

      // Assert
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        isLocked: true,
        temporaryLockDateEnd: null,
        consecutiveFailedMfaAttempts: 0
      });
    });

    test("should save a temporary lock and clear it with the failures", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ consecutiveFailedMfaAttempts: 4 });
      await userStore.incrementFailedMfaAttempts(userId);
      const user = (await userStore.findById(userId))!;
      const now = new Date("2026-07-12T00:00:00.000Z");
      user.escalateMfaLock(now);

      // Action
      await userStore.saveMfaLock(user);

      // Assert
      const locked = (await userStore.findById(userId))!.toJSON();
      expect(locked.temporaryLockDateEnd?.getTime()).toBe(now.getTime() + 5 * 60 * 1000);
      expect(locked.isLocked).toBeFalsy();
      await userStore.resetMfaFailures(userId);
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        temporaryLockDateEnd: null,
        consecutiveFailedMfaAttempts: 0
      });
    });

    test("should unlock a permanently locked user", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ isLocked: true, consecutiveFailedMfaAttempts: 20 });

      // Action
      await userStore.unlock(userId);

      // Assert
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        isLocked: false,
        temporaryLockDateEnd: null,
        consecutiveFailedMfaAttempts: 0
      });
    });
  });

  describe(`TotpFactorStore contract: ${name}`, () => {
    test("should insert an unverified factor and find it by user", async () => {
      // Setup
      const { totpFactorStore, newUser } = await setup();
      const userId = await newUser();
      const otherUserId = await newUser();
      const encryptedSecret = Buffer.from("secret");

      // Action
      const inserted = await totpFactorStore.insert({ userId, encryptedSecret });
      const found = await totpFactorStore.findByUser(userId);

      // Assert
      expect(inserted.isVerified).toBe(false);
      expect(found?.id).toBe(inserted.id);
      expect(Buffer.from(found!.encryptedSecret).equals(encryptedSecret)).toBe(true);
      expect(await totpFactorStore.findByUser(otherUserId)).toBeNull();
      expect(await totpFactorStore.hasVerifiedFactor(userId)).toBe(false);
    });

    test("should only count a factor once it is saved as verified", async () => {
      // Setup
      const { totpFactorStore, newUser } = await setup();
      const userId = await newUser();
      const factor = await totpFactorStore.insert({ userId, encryptedSecret: Buffer.from("secret") });
      factor.markVerified();

      // Action
      const saved = await totpFactorStore.saveVerified(factor);

      // Assert
      expect(saved.isVerified).toBe(true);
      expect((await totpFactorStore.findByUser(userId))!.isVerified).toBe(true);
      expect(await totpFactorStore.hasVerifiedFactor(userId)).toBe(true);
    });

    test("should delete the factor", async () => {
      // Setup
      const { totpFactorStore, newUser } = await setup();
      const userId = await newUser();
      const factor = await totpFactorStore.insert({ userId, encryptedSecret: Buffer.from("secret") });

      // Action
      await totpFactorStore.delete(factor);

      // Assert
      expect(await totpFactorStore.findByUser(userId)).toBeNull();
    });

    test("should keep a user to one factor", async () => {
      // Setup
      const { totpFactorStore, newUser } = await setup();
      const userId = await newUser();
      await totpFactorStore.insert({ userId, encryptedSecret: Buffer.from("first") });

      // Action
      const second = totpFactorStore.insert({ userId, encryptedSecret: Buffer.from("second") });

      // Assert
      await expect(second).rejects.toThrow();
    });
  });

  describe(`WebAuthnCredentialStore contract: ${name}`, () => {
    test("should insert a credential and find it by id and by credential id", async () => {
      // Setup
      const { webAuthnCredentialStore, newUser } = await setup();
      const userId = await newUser();

      // Action
      const inserted = await webAuthnCredentialStore.insert(passkey(userId, { credentialId: "cred-1", name: "Phone" }));
      const byId = await webAuthnCredentialStore.findById(inserted.id);
      const byCredentialId = await webAuthnCredentialStore.findByCredentialId("cred-1");

      // Assert
      expect(byId?.toJSON()).toMatchObject({
        userId,
        credentialId: "cred-1",
        publicKey: "public-key",
        counter: 1,
        transports: ["internal", "usb"],
        name: "Phone",
        lastUsedAt: null
      });
      expect(byCredentialId?.id).toBe(inserted.id);
      expect(await webAuthnCredentialStore.findById(randomUUID())).toBeNull();
      expect(await webAuthnCredentialStore.findByCredentialId("other")).toBeNull();
    });

    test("should list only the user's credentials, oldest first", async () => {
      // Setup
      const { webAuthnCredentialStore, newUser } = await setup();
      const userId = await newUser();
      const otherUserId = await newUser();
      const first = await webAuthnCredentialStore.insert(passkey(userId, { name: "First" }));
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      const second = await webAuthnCredentialStore.insert(passkey(userId, { name: "Second" }));
      await webAuthnCredentialStore.insert(passkey(otherUserId));

      // Action
      const listed = await webAuthnCredentialStore.listByUser(userId);

      // Assert
      expect(listed.map((credential) => credential.id)).toEqual([first.id, second.id]);
    });

    test("should refuse a credential id that is already registered", async () => {
      // Setup
      const { webAuthnCredentialStore, newUser } = await setup();
      await webAuthnCredentialStore.insert(passkey(await newUser(), { credentialId: "taken" }));

      // Action
      const duplicate = webAuthnCredentialStore.insert(passkey(await newUser(), { credentialId: "taken" }));

      // Assert
      await expect(duplicate).rejects.toThrow();
    });

    test("should save a rename without undoing a use saved since the read", async () => {
      // Setup
      const { webAuthnCredentialStore, newUser } = await setup();
      const userId = await newUser();
      const inserted = await webAuthnCredentialStore.insert(passkey(userId));
      const renaming = (await webAuthnCredentialStore.findById(inserted.id))!;
      const signingIn = (await webAuthnCredentialStore.findById(inserted.id))!;
      const usedAt = new Date("2026-07-12T00:00:00.000Z");
      signingIn.recordUse({ counter: 9, at: usedAt });
      await webAuthnCredentialStore.saveUse(signingIn);
      renaming.rename("Renamed");

      // Action
      const saved = await webAuthnCredentialStore.saveName(renaming);

      // Assert
      expect(saved!.toJSON()).toMatchObject({ name: "Renamed", counter: 9 });
      expect(saved!.lastUsedAt?.getTime()).toBe(usedAt.getTime());
      expect(saved!.credentialId).toBe(inserted.credentialId);
    });

    test("should save a use without undoing a rename saved since the read", async () => {
      // Setup
      const { webAuthnCredentialStore, newUser } = await setup();
      const userId = await newUser();
      const inserted = await webAuthnCredentialStore.insert(passkey(userId));
      const renaming = (await webAuthnCredentialStore.findById(inserted.id))!;
      const signingIn = (await webAuthnCredentialStore.findById(inserted.id))!;
      renaming.rename("Renamed");
      await webAuthnCredentialStore.saveName(renaming);
      signingIn.recordUse({ counter: 4, at: new Date("2026-07-12T00:00:00.000Z") });

      // Action
      const saved = await webAuthnCredentialStore.saveUse(signingIn);

      // Assert
      expect(saved!.toJSON()).toMatchObject({ name: "Renamed", counter: 4 });
    });

    test("should report a saved credential that is gone", async () => {
      // Setup
      const { webAuthnCredentialStore, newUser } = await setup();
      const userId = await newUser();
      const credential = await webAuthnCredentialStore.insert(passkey(userId));
      await webAuthnCredentialStore.delete(credential);
      credential.rename("Renamed");

      // Action
      const results = [
        await webAuthnCredentialStore.saveName(credential),
        await webAuthnCredentialStore.saveUse(credential)
      ];

      // Assert
      expect(results).toEqual([null, null]);
    });

    test("should delete the credential", async () => {
      // Setup
      const { webAuthnCredentialStore, newUser } = await setup();
      const userId = await newUser();
      const credential = await webAuthnCredentialStore.insert(passkey(userId));

      // Action
      await webAuthnCredentialStore.delete(credential);

      // Assert
      expect(await webAuthnCredentialStore.listByUser(userId)).toEqual([]);
    });
  });

  describe(`RecoveryCodeStore contract: ${name}`, () => {
    test("should store a user's set and read it back with the same codes", async () => {
      // Setup
      const { recoveryCodeStore, newUser } = await setup();
      const userId = await newUser();
      const { set, codes } = RecoveryCodeSet.generate(userId, cipher);

      // Action
      await recoveryCodeStore.replace(set);

      // Assert
      const found = await recoveryCodeStore.findByUser(userId);
      expect(await found?.codes(cipher)).toEqual(codes);
      expect(await recoveryCodeStore.findByUser(await newUser())).toBeNull();
    });

    test("should replace the user's one set rather than add another", async () => {
      // Setup
      const { recoveryCodeStore, newUser } = await setup();
      const userId = await newUser();
      await recoveryCodeStore.replace(RecoveryCodeSet.generate(userId, cipher).set);
      const fresh = RecoveryCodeSet.generate(userId, cipher);

      // Action
      await recoveryCodeStore.replace(fresh.set);

      // Assert
      expect(await (await recoveryCodeStore.findByUser(userId))!.codes(cipher)).toEqual(fresh.codes);
    });

    test("should save a set with a code spent", async () => {
      // Setup
      const { recoveryCodeStore, newUser } = await setup();
      const userId = await newUser();
      const { set, codes } = RecoveryCodeSet.generate(userId, cipher);
      await recoveryCodeStore.replace(set);
      const locked = (await recoveryCodeStore.findByUserForUpdate(userId))!;
      await locked.consume(codes[3], cipher);

      // Action
      await recoveryCodeStore.save(locked);

      // Assert
      expect(await (await recoveryCodeStore.findByUser(userId))!.codes(cipher)).toEqual(
        codes.filter((_, index) => index !== 3)
      );
    });

    test("should report no set for the locking read when the user has none", async () => {
      // Setup
      const { recoveryCodeStore, newUser } = await setup();

      // Action
      const found = await recoveryCodeStore.findByUserForUpdate(await newUser());

      // Assert
      expect(found).toBeNull();
    });

    test("should delete a user's set and leave other users' alone", async () => {
      // Setup
      const { recoveryCodeStore, newUser } = await setup();
      const userId = await newUser();
      const otherUserId = await newUser();
      await recoveryCodeStore.replace(RecoveryCodeSet.generate(userId, cipher).set);
      await recoveryCodeStore.replace(RecoveryCodeSet.generate(otherUserId, cipher).set);

      // Action
      await recoveryCodeStore.deleteByUser(userId);

      // Assert
      expect(await recoveryCodeStore.findByUser(userId)).toBeNull();
      expect(await recoveryCodeStore.findByUser(otherUserId)).not.toBeNull();
    });
  });
};
