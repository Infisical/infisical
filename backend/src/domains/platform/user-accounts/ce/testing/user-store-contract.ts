import { randomUUID } from "node:crypto";

import { TUsersInsert } from "@app/db/schemas";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { EmailAddress } from "../models/email-address";
import { SecretsActivation } from "../models/secrets-activation";
import { TSecretsActivationStore, TUserActionStore, TUserAliasStore, TUserStore } from "../services/dependencies";
import { InMemorySecretsActivationStore } from "./in-memory-secrets-activation-store";
import { InMemoryUserActionStore } from "./in-memory-user-action-store";
import { InMemoryUserAliasStore } from "./in-memory-user-alias-store";
import { InMemoryUserStore } from "./in-memory-user-store";

export type TUserKeyMaterial = { publicKey: string; encryptedPrivateKey: string; salt: string };

// Orgs aren't owned by these stores, so each backend creates its own.
export type TUserAccountsStoreFixture = {
  userStore: TUserStore;
  userActionStore: TUserActionStore;
  userAliasStore: TUserAliasStore;
  secretsActivationStore: TSecretsActivationStore;
  newUser: (overrides?: Partial<TUsersInsert>, keyMaterial?: TUserKeyMaterial) => Promise<string>;
  newOrg: () => Promise<string>;
  newAlias: (userId: string) => Promise<void>;
  aliasCount: (userId: string) => Promise<number>;
  // A legacy writer changing the password outside the store.
  setPassword: (userId: string, hashedPassword: string) => Promise<void>;
};

export const inMemoryUserAccountsStoreFixture = async (): Promise<TUserAccountsStoreFixture> => {
  const userStore = new InMemoryUserStore();
  const userAliasStore = new InMemoryUserAliasStore();
  return {
    userStore,
    userAliasStore,
    userActionStore: new InMemoryUserActionStore(),
    secretsActivationStore: new InMemorySecretsActivationStore(),
    newUser: async (overrides, keyMaterial) => userStore.add(overrides, keyMaterial).id,
    newOrg: async () => randomUUID(),
    newAlias: async (userId) => userAliasStore.add(userId),
    aliasCount: async (userId) => userAliasStore.count(userId),
    setPassword: async (userId, hashedPassword) => userStore.setPassword(userId, hashedPassword)
  };
};

export const describeUserAccountsStoreContract = (name: string, setup: () => Promise<TUserAccountsStoreFixture>) => {
  describe(`UserStore contract: ${name}`, () => {
    test("should find a user by id and by its exact username", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ username: "Mixed.Case@example.com" });

      // Action
      const byId = await userStore.findById(userId);
      const byUsername = await userStore.findByUsername("Mixed.Case@example.com");
      const byOtherCase = await userStore.findByUsername("mixed.case@example.com");
      const missing = await userStore.findById(randomUUID());

      // Assert
      expect(byId?.id).toBe(userId);
      expect(byUsername?.id).toBe(userId);
      expect(byOtherCase).toBeNull();
      expect(missing).toBeNull();
    });

    test("should read the profile with the user's key material and without the password hash", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const keyMaterial = { publicKey: "public", encryptedPrivateKey: "private", salt: "salt" };
      const userId = await newUser({ hashedPassword: "hash" }, keyMaterial);
      const withoutKeysId = await newUser();

      // Action
      const profile = await userStore.findProfile(userId);
      const withoutKeys = await userStore.findProfile(withoutKeysId);
      const missing = await userStore.findProfile(randomUUID());

      // Assert
      expect(profile).toMatchObject({ id: userId, hashedPassword: null, ...keyMaterial });
      expect(withoutKeys).toMatchObject({ id: withoutKeysId, publicKey: null, salt: null });
      expect(missing).toBeNull();
    });

    test("should save a new name and leave the rest of the row alone", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ hashedPassword: "hash", isLocked: true });
      const user = await userStore.findById(userId);
      user!.rename({ firstName: "Ada", lastName: "Lovelace" });

      // Action
      await userStore.saveName(user!);

      // Assert
      const saved = (await userStore.findById(userId))!.toJSON();
      expect(saved).toMatchObject({ firstName: "Ada", lastName: "Lovelace", hashedPassword: "hash", isLocked: true });
    });

    test("should save the auth methods with the cleared password", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ hashedPassword: "hash", authMethods: [AuthMethod.EMAIL, AuthMethod.GOOGLE] });
      const user = await userStore.findById(userId);
      user!.changeAuthMethods([AuthMethod.GOOGLE]);

      // Action
      const saved = await userStore.saveAuthMethods(user!);

      // Assert
      expect(saved.authMethods).toEqual([AuthMethod.GOOGLE]);
      expect(saved.hasPassword).toBe(false);
      expect((await userStore.findById(userId))!.toJSON().hashedPassword).toBeNull();
    });

    test("should keep a password set after the read when email sign-in stays", async () => {
      // Setup
      const { userStore, newUser, setPassword } = await setup();
      const userId = await newUser({ hashedPassword: "old", authMethods: [AuthMethod.EMAIL] });
      const user = await userStore.findById(userId);
      user!.changeAuthMethods([AuthMethod.EMAIL, AuthMethod.GITHUB]);

      // Action
      await setPassword(userId, "new");
      await userStore.saveAuthMethods(user!);

      // Assert
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        hashedPassword: "new",
        authMethods: [AuthMethod.EMAIL, AuthMethod.GITHUB]
      });
    });

    test("should save a password and leave every other column alone", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({
        hashedPassword: "old",
        authMethods: [AuthMethod.EMAIL, AuthMethod.GOOGLE],
        isLocked: true
      });
      const user = await userStore.findById(userId);
      user!.replacePassword("new");

      // Action
      const saved = await userStore.savePassword(user!);

      // Assert
      expect(saved.toJSON().hashedPassword).toBe("new");
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        hashedPassword: "new",
        authMethods: [AuthMethod.EMAIL, AuthMethod.GOOGLE],
        isLocked: true
      });
    });

    test("should save a password setup with the auth methods it turned on", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ hashedPassword: null, authMethods: [AuthMethod.GOOGLE], isLocked: true });
      const user = await userStore.findById(userId);
      user!.setupPassword("hash");

      // Action
      await userStore.savePasswordSetup(user!);

      // Assert
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        hashedPassword: "hash",
        authMethods: [AuthMethod.GOOGLE, AuthMethod.EMAIL],
        isLocked: true
      });
    });

    test("should save the email, the username and the auth methods and leave the rest alone", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ hashedPassword: "hash", authMethods: [AuthMethod.GOOGLE], firstName: "Ada" });
      const user = await userStore.findById(userId);
      user!.changeEmail(EmailAddress.parse("new@example.com"));

      // Action
      await userStore.saveEmail(user!);

      // Assert
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        email: "new@example.com",
        username: "new@example.com",
        authMethods: [AuthMethod.GOOGLE, AuthMethod.EMAIL],
        hashedPassword: "hash",
        firstName: "Ada"
      });
      expect(await userStore.findByUsername("new@example.com")).not.toBeNull();
    });
  });

  describe(`UserAliasStore contract: ${name}`, () => {
    test("should delete only the given user's aliases", async () => {
      // Setup
      const { userAliasStore, newUser, newAlias, aliasCount } = await setup();
      const userId = await newUser();
      const otherUserId = await newUser();
      await newAlias(userId);
      await newAlias(userId);
      await newAlias(otherUserId);

      // Action
      await userAliasStore.deleteByUserId(userId);

      // Assert
      expect(await aliasCount(userId)).toBe(0);
      expect(await aliasCount(otherUserId)).toBe(1);
    });
  });

  describe(`UserActionStore contract: ${name}`, () => {
    test("should find an action the user recorded and no other", async () => {
      // Setup
      const { userActionStore, newUser } = await setup();
      const userId = await newUser();
      const otherUserId = await newUser();
      const inserted = await userActionStore.insert({ userId, action: "first_login" });

      // Action
      const found = await userActionStore.find({ userId, action: "first_login" });
      const otherAction = await userActionStore.find({ userId, action: "other" });
      const otherUser = await userActionStore.find({ userId: otherUserId, action: "first_login" });

      // Assert
      expect(found).toEqual(inserted);
      expect(otherAction).toBeNull();
      expect(otherUser).toBeNull();
    });
  });

  describe(`SecretsActivationStore contract: ${name}`, () => {
    test("should insert a user's activation for one org and save its stages", async () => {
      // Setup
      const { secretsActivationStore, newUser, newOrg } = await setup();
      const userId = await newUser();
      const orgId = await newOrg();
      const otherOrgId = await newOrg();
      const startedAt = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
      await secretsActivationStore.upsert(SecretsActivation.start({ userId, orgId }, startedAt));

      // Action
      const found = await secretsActivationStore.findForUpdate({ userId, orgId });
      const stage = found!.advance();
      await secretsActivationStore.save(found!);

      // Assert
      expect(stage).toBe("THREE_DAYS");
      const saved = await secretsActivationStore.findForUpdate({ userId, orgId });
      expect(saved!.times.firstSecretCreatedAt?.getTime()).toBe(startedAt.getTime());
      expect(saved!.times.returnedAfterThreeDaysAt).toBeInstanceOf(Date);
      expect(await secretsActivationStore.findForUpdate({ userId, orgId: otherOrgId })).toBeNull();
    });

    test("should overwrite the first stamp when the row already exists", async () => {
      // Setup
      const { secretsActivationStore, newUser, newOrg } = await setup();
      const userId = await newUser();
      const orgId = await newOrg();
      await secretsActivationStore.upsert(SecretsActivation.start({ userId, orgId }, new Date("2026-01-01")));
      const later = new Date("2026-02-01");

      // Action
      const upserted = await secretsActivationStore.upsert(SecretsActivation.start({ userId, orgId }, later));

      // Assert
      expect(upserted.times.firstSecretCreatedAt?.getTime()).toBe(later.getTime());
    });
  });
};
