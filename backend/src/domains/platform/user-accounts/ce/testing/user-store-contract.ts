import { randomUUID } from "node:crypto";

import { TUsersInsert } from "@app/db/schemas";
import { StateConflictError } from "@app/domains/lib/errors";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { EmailAddress } from "../models/email-address";
import { SecretsActivation } from "../models/secrets-activation";
import { User } from "../models/user";
import { UserAlias, UserAliasType } from "../models/user-alias";
import { TSecretsActivationStore, TUserActionStore, TUserAliasStore, TUserStore } from "../services/dependencies";
import { InMemorySecretsActivationStore } from "./in-memory-secrets-activation-store";
import { InMemoryUserActionStore } from "./in-memory-user-action-store";
import { InMemoryUserAliasStore } from "./in-memory-user-alias-store";
import { InMemoryUserStore } from "./in-memory-user-store";

export type TUserKeyMaterial = { publicKey: string; encryptedPrivateKey: string; salt: string; verifier?: string };

// Orgs aren't owned by these stores, so each backend creates its own.
export type TUserAccountsStoreFixture = {
  userStore: TUserStore;
  userActionStore: TUserActionStore;
  userAliasStore: TUserAliasStore;
  secretsActivationStore: TSecretsActivationStore;
  newUser: (
    overrides?: Partial<TUsersInsert> & { id?: string; updatedAt?: Date },
    keyMaterial?: TUserKeyMaterial
  ) => Promise<string>;
  newOrg: () => Promise<string>;
  newAlias: (userId: string) => Promise<void>;
  aliasCount: (userId: string) => Promise<number>;
  // A legacy writer changing the password outside the store.
  setPassword: (userId: string, hashedPassword: string) => Promise<void>;
  hasKeyRow: (userId: string) => Promise<boolean>;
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
    newAlias: async (userId) => {
      userAliasStore.add(userId);
    },
    aliasCount: async (userId) => userAliasStore.count(userId),
    setPassword: async (userId, hashedPassword) => userStore.setPassword(userId, hashedPassword),
    hasKeyRow: async (userId) => userStore.hasKeyRow(userId)
  };
};

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

// Ids under a fresh random prefix, so a scan starting at `start` meets this test's rows before any other's.
const idRange = () => {
  const prefix = randomUUID().slice(0, 8);
  return {
    start: `${prefix}-0000-4000-8000-000000000000`,
    at: (n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, "0")}`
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

    test("should save the email verification without undoing an acceptance saved since the read", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ isAccepted: false, isEmailVerified: false });
      const stale = (await userStore.findById(userId))!;
      const fresh = (await userStore.findById(userId))!;
      fresh.markVerified();
      await userStore.saveVerification(fresh);
      stale.markEmailVerified();

      // Action
      await userStore.saveEmailVerified(stale);

      // Assert
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({ isAccepted: true, isEmailVerified: true });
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
    test("should insert a new account and refuse a username another account holds", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      await newUser({ username: "taken@example.com", email: "taken@example.com" });
      const user = User.create({
        email: "fresh@example.com",
        firstName: "Ada",
        lastName: "Lovelace",
        isVerified: true,
        authMethods: [AuthMethod.GITHUB],
        providerVerified: { authMethod: AuthMethod.GITHUB, isVerified: true }
      });
      const duplicate = User.create({ email: "taken@example.com", isVerified: false, authMethods: [] });

      // Action
      const inserted = await userStore.insert(user);
      const refused = await userStore.insert(duplicate).catch((error: unknown) => error);

      // Assert
      expect(refused).toBeInstanceOf(StateConflictError);
      expect((await userStore.findById(inserted.id))!.toJSON()).toMatchObject({
        username: "fresh@example.com",
        email: "fresh@example.com",
        isAccepted: true,
        isEmailVerified: true,
        isGitHubVerified: true,
        isGhost: false
      });
    });

    test("should save the verification, the devices and the provider changes each without the other columns", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({
        isAccepted: false,
        isEmailVerified: false,
        hashedPassword: "hash",
        authMethods: [AuthMethod.EMAIL],
        firstName: "Old"
      });
      const user = (await userStore.findById(userId))!;
      user.markVerified();
      user.recordDevice({ ip: "10.0.0.1", userAgent: "agent" });
      user.linkProvider({ authMethod: AuthMethod.GOOGLE, firstName: "Ada", lastName: "L", isVerifiedByProvider: true });
      user.moveToProviderEmail({
        email: "moved@example.com",
        authMethod: AuthMethod.GOOGLE,
        isVerifiedByProvider: true
      });

      // Action
      await userStore.saveVerification(user);
      const afterVerification = (await userStore.findById(userId))!.toJSON();
      await userStore.saveDevices(user);
      const afterDevices = (await userStore.findById(userId))!.toJSON();
      await userStore.saveProviderLink(user);
      const afterLink = (await userStore.findById(userId))!.toJSON();
      await userStore.saveProviderEmail(user);

      // Assert
      expect(afterVerification).toMatchObject({ isAccepted: true, isEmailVerified: true, firstName: "Old" });
      expect(afterVerification.devices ?? null).toBeNull();
      expect(afterDevices.devices).toEqual([{ ip: "10.0.0.1", userAgent: "agent" }]);
      expect(afterDevices.authMethods).toEqual([AuthMethod.EMAIL]);
      expect(afterLink).toMatchObject({
        authMethods: [AuthMethod.EMAIL, AuthMethod.GOOGLE],
        firstName: "Ada",
        lastName: "L",
        isGoogleVerified: true
      });
      expect(afterLink.username).not.toBe("moved@example.com");
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        username: "moved@example.com",
        email: "moved@example.com",
        hashedPassword: "hash"
      });
    });

    test("should save the identity and refuse a username another account holds", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ hashedPassword: "hash" });
      await newUser({ username: "held@example.com", email: "held@example.com" });
      const user = (await userStore.findById(userId))!;
      user.applyIdentity({ email: "renamed@example.com", firstName: "Grace", lastName: "Hopper" });
      const clash = (await userStore.findById(userId))!;
      clash.applyIdentity({ email: "held@example.com" });

      // Action
      await userStore.saveIdentity(user);
      const refused = userStore.saveIdentity(clash);

      // Assert
      await expect(refused).rejects.toThrow(StateConflictError);
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        username: "renamed@example.com",
        email: "renamed@example.com",
        firstName: "Grace",
        lastName: "Hopper",
        hashedPassword: "hash"
      });
    });

    test("should refuse to save an email, username or provider email another account holds as its username", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const held = `held-${randomUUID()}@example.com`;
      const userId = await newUser({ email: held.toUpperCase(), hashedPassword: "hash" });
      await newUser({ username: held, email: held });
      const before = (await userStore.findById(userId))!.toJSON();
      const changingEmail = (await userStore.findById(userId))!;
      changingEmail.changeEmail(EmailAddress.parse(held));
      const takingEmail = (await userStore.findById(userId))!;
      takingEmail.takeEmailAsUsername();
      const providerEmail = (await userStore.findById(userId))!;
      providerEmail.applyIdentity({ email: held });

      // Action
      const refusals = await Promise.allSettled([
        userStore.saveEmail(changingEmail),
        userStore.saveUsername(takingEmail),
        userStore.saveProviderEmail(providerEmail)
      ]);

      // Assert
      for (const refusal of refusals) {
        expect(refusal.status).toBe("rejected");
        expect((refusal as PromiseRejectedResult).reason).toBeInstanceOf(StateConflictError);
      }
      expect((await userStore.findById(userId))!.username).toBe(before.username);
    });

    test("should count failed password attempts and reset them", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser();

      // Action
      await Promise.all([
        userStore.incrementFailedPasswordAttempts(userId),
        userStore.incrementFailedPasswordAttempts(userId)
      ]);
      const counted = (await userStore.findById(userId))!.consecutiveFailedPasswordAttempts;
      await userStore.resetFailedPasswordAttempts(userId);

      // Assert
      expect(counted).toBe(2);
      expect((await userStore.findById(userId))!.consecutiveFailedPasswordAttempts).toBe(0);
    });

    test("should list users by id without ghosts", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const [real, ghost] = [await newUser(), await newUser({ isGhost: true })];

      // Action
      const users = await userStore.listByIds([real, ghost, randomUUID()]);

      // Assert
      expect(users.map((user) => user.id)).toEqual([real]);
    });

    test("should list users by their exact usernames, ghosts included", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const username = `Exact.${randomUUID()}@example.com`;
      const [exact, ghost] = [
        await newUser({ username, email: username }),
        await newUser({ username: `ghost-${username}`, isGhost: true })
      ];

      // Action
      const users = await userStore.listByUsernames([username, `ghost-${username}`, username.toLowerCase()]);

      // Assert
      expect(users.map((user) => user.id).sort()).toEqual([exact, ghost].sort());
      expect(await userStore.listByUsernames([])).toEqual([]);
    });

    test("should insert an invited placeholder once and touch the account an invitation reuses", async () => {
      // Setup
      const { userStore } = await setup();
      const email = `invited-${randomUUID()}@example.com`;
      const inserted = await userStore.findOrInsertInvited(User.invited(email));
      const before = inserted.toJSON().updatedAt;

      // Action
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      const reused = await userStore.findOrInsertInvited(User.invited(email));

      // Assert
      expect(inserted).toMatchObject({ username: email, email, isAccepted: false, isEmailVerified: false });
      expect(reused.id).toBe(inserted.id);
      expect(new Date(reused.toJSON().updatedAt).getTime()).toBeGreaterThan(new Date(before).getTime());
    });

    test("should keep a touched account from the orphan sweep and report one that is gone", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const ids = idRange();
      const userId = await newUser({ id: ids.at(1), isAccepted: false, hashedPassword: null, updatedAt: daysAgo(30) });

      // Action
      const touched = await userStore.touch(userId);
      const candidates = await userStore.lockOrphanCandidates({
        updatedBefore: daysAgo(7),
        afterId: ids.start,
        limit: 1
      });

      // Assert
      expect(touched).toBe(true);
      expect(candidates).not.toContain(userId);
      expect(await userStore.touch(randomUUID())).toBe(false);
    });

    test("should give as orphan candidates only accounts nobody finished setting up", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const ids = idRange();
      const orphan = { isAccepted: false, hashedPassword: null, updatedAt: daysAgo(30) };
      const [candidate, accepted, withPassword, ghost, admin, recent] = await Promise.all([
        newUser({ ...orphan, id: ids.at(1) }),
        newUser({ ...orphan, id: ids.at(2), isAccepted: true }),
        newUser({ ...orphan, id: ids.at(3), hashedPassword: "hash" }),
        newUser({ ...orphan, id: ids.at(4), isGhost: true }),
        newUser({ ...orphan, id: ids.at(5), superAdmin: true }),
        newUser({ ...orphan, id: ids.at(6), updatedAt: new Date() })
      ]);
      const mine = new Set([candidate, accepted, withPassword, ghost, admin, recent]);

      // Action
      const candidates = await userStore.lockOrphanCandidates({
        updatedBefore: daysAgo(7),
        afterId: ids.start,
        limit: 10
      });

      // Assert
      expect(candidates.filter((id) => mine.has(id))).toEqual([candidate]);
    });

    test("should page orphan candidates in id order after the given id, at most the limit at once", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const ids = idRange();
      const orphan = { isAccepted: false, hashedPassword: null, updatedAt: daysAgo(30) };
      await Promise.all([3, 1, 2].map((n) => newUser({ ...orphan, id: ids.at(n) })));

      // Action
      const first = await userStore.lockOrphanCandidates({ updatedBefore: daysAgo(7), afterId: ids.start, limit: 2 });
      const next = await userStore.lockOrphanCandidates({ updatedBefore: daysAgo(7), afterId: first[1], limit: 1 });

      // Assert
      expect(first).toEqual([ids.at(1), ids.at(2)]);
      expect(next).toEqual([ids.at(3)]);
    });

    test("should delete only the given accounts that are still orphan candidates, key row and alias included", async () => {
      // Setup
      const { userStore, newUser, newAlias } = await setup();
      const orphan = { isAccepted: false, hashedPassword: null, updatedAt: daysAgo(30) };
      const [swept, accepted, withPassword, ghost, admin, recent, notGiven] = await Promise.all([
        newUser(orphan),
        newUser({ ...orphan, isAccepted: true }),
        newUser({ ...orphan, hashedPassword: "hash" }),
        newUser({ ...orphan, isGhost: true }),
        newUser({ ...orphan, superAdmin: true }),
        newUser({ ...orphan, updatedAt: new Date() }),
        newUser(orphan)
      ]);
      await userStore.ensureKeyPlaceholder(swept);
      await newAlias(swept);

      // Action
      const deleted = await userStore.deleteOrphans({
        userIds: [swept, accepted, withPassword, ghost, admin, recent, randomUUID()],
        updatedBefore: daysAgo(7)
      });
      const none = await userStore.deleteOrphans({ userIds: [], updatedBefore: daysAgo(7) });

      // Assert
      expect([deleted, none]).toEqual([1, 0]);
      expect(await userStore.findById(swept)).toBeNull();
      const kept = await userStore.listByIds([accepted, withPassword, admin, recent, notGiven]);
      expect(kept.map((user) => user.id).sort()).toEqual([accepted, withPassword, admin, recent, notGiven].sort());
      expect(await userStore.findById(ghost)).not.toBeNull();
    });

    test("should save a completed signup and an account a provider's signup verified, each without other columns", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const [emailSignupId, providerSignupId] = await Promise.all([
        newUser({
          isAccepted: false,
          isEmailVerified: false,
          firstName: "Old",
          lastName: "Name",
          authMethods: [AuthMethod.EMAIL]
        }),
        newUser({ isAccepted: false, isEmailVerified: false, firstName: "Kept", isGitHubVerified: false })
      ]);
      const emailSignup = (await userStore.findById(emailSignupId))!;
      emailSignup.completeSignup({ firstName: "Ada", hashedPassword: "hash" });
      emailSignup.markEmailVerified();
      const providerSignup = (await userStore.findById(providerSignupId))!;
      providerSignup.confirmProviderSignup(AuthMethod.GITHUB);
      providerSignup.rename({ firstName: "Unsaved", lastName: "Unsaved" });

      // Action
      await userStore.saveSignupCompletion(emailSignup);
      await userStore.saveProviderVerification(providerSignup);

      // Assert
      expect((await userStore.findById(emailSignupId))!.toJSON()).toMatchObject({
        firstName: "Ada",
        lastName: "Name",
        hashedPassword: "hash",
        isAccepted: true,
        isEmailVerified: false,
        authMethods: [AuthMethod.EMAIL]
      });
      expect((await userStore.findById(providerSignupId))!.toJSON()).toMatchObject({
        isAccepted: true,
        isEmailVerified: true,
        isGitHubVerified: true,
        firstName: "Kept"
      });
    });

    test("should save the server admin flag alone and count the server admins", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const userId = await newUser({ firstName: "Kept" });
      const before = await userStore.countServerAdmins();
      const user = (await userStore.findById(userId))!;
      user.grantServerAdmin();
      user.rename({ firstName: "Unsaved", lastName: "Unsaved" });

      // Action
      await userStore.saveServerAdmin(user);
      const granted = await userStore.countServerAdmins();
      user.revokeServerAdmin();
      await userStore.saveServerAdmin(user);

      // Assert
      expect(granted).toBe(before + 1);
      expect(await userStore.countServerAdmins()).toBe(before);
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({ superAdmin: false, firstName: "Kept" });
    });

    test("should list the server admins' ids", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const adminId = await newUser({ superAdmin: true });
      const userId = await newUser();

      // Action
      const adminIds = await userStore.listServerAdminIds();

      // Assert
      expect(adminIds).toContain(adminId);
      expect(adminIds).not.toContain(userId);
    });

    test("should list the server admins' emails", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const adminId = await newUser({ superAdmin: true });
      await newUser();

      // Action
      const emails = await userStore.listServerAdminEmails();

      // Assert
      const admin = (await userStore.findById(adminId))!.toJSON();
      expect(emails).toContain(admin.email);
      expect(emails).toHaveLength((await userStore.listServerAdminIds()).length);
    });

    test("should list every account with exactly the email, ghosts included", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const email = `dup-${randomUUID()}@example.com`;
      const first = await newUser({ email, username: `a-${randomUUID()}` });
      const ghost = await newUser({ email, username: `b-${randomUUID()}`, isGhost: true });
      await newUser({ email: email.toUpperCase(), username: `c-${randomUUID()}` });

      // Action
      const accounts = await userStore.listByEmail(email);

      // Assert
      expect(accounts.map((account) => account.id).sort()).toEqual([first, ghost].sort());
    });

    test("should save the username and leave the rest of the row alone", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const email = `Mixed-${randomUUID()}@Example.com`;
      const userId = await newUser({ email, username: `old-${randomUUID()}`, hashedPassword: "hash" });
      const user = (await userStore.findById(userId))!;
      user.takeEmailAsUsername();
      user.rename({ firstName: "Unsaved", lastName: "Unsaved" });

      // Action
      await userStore.saveUsername(user);

      // Assert
      expect((await userStore.findById(userId))!.toJSON()).toMatchObject({
        username: email.toLowerCase(),
        email,
        hashedPassword: "hash",
        firstName: "Test"
      });
    });

    test("should delete the given users once, returning the rows as they were, and leave others alone", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const first = await newUser({ firstName: "First" });
      const second = await newUser();
      const kept = await newUser();

      // Action
      const deleted = await userStore.deleteByIds([first, second, randomUUID()]);
      const again = await userStore.deleteByIds([first]);

      // Assert
      expect(deleted.map((user) => user.id).sort()).toEqual([first, second].sort());
      expect(deleted.find((user) => user.id === first)?.firstName).toBe("First");
      expect(again).toEqual([]);
      expect(await userStore.findById(first)).toBeNull();
      expect(await userStore.findById(kept)).not.toBeNull();
      expect(await userStore.deleteByIds([])).toEqual([]);
    });

    test("should list non-ghost users for a server admin by search term, admins only on request, ordered by username", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const term = randomUUID();
      const [admin, byLastName] = await Promise.all([
        newUser({ username: `a-${term}@example.com`, email: `a-${term}@example.com`, superAdmin: true }),
        newUser({ username: `b-${randomUUID()}@example.com`, lastName: `Last ${term.toUpperCase()}` }),
        newUser({ username: `c-${term}@example.com`, email: `c-${term}@example.com`, isGhost: true })
      ]);

      // Action
      const all = await userStore.listForServerAdmin({ limit: 10, offset: 0, searchTerm: term, adminsOnly: false });
      const admins = await userStore.listForServerAdmin({ limit: 10, offset: 0, searchTerm: term, adminsOnly: true });
      const secondPage = await userStore.listForServerAdmin({
        limit: 1,
        offset: 1,
        searchTerm: term,
        adminsOnly: false
      });

      // Assert
      expect(all.users.map((user) => user.id)).toEqual([admin, byLastName]);
      expect(all.total).toBe(2);
      expect(admins.users.map((user) => user.id)).toEqual([admin]);
      expect(secondPage).toMatchObject({ users: [expect.objectContaining({ id: byLastName })], total: 2 });
    });

    test("should give an account one key placeholder however often it is asked", async () => {
      // Setup
      const { userStore, newUser, hasKeyRow } = await setup();
      const userId = await newUser({ isAccepted: false });

      // Action
      await userStore.ensureKeyPlaceholder(userId);
      await userStore.ensureKeyPlaceholder(userId);

      // Assert
      expect(await hasKeyRow(userId)).toBe(true);
    });

    test("should read the SRP key material by username in any case and save a handshake", async () => {
      // Setup
      const { userStore, newUser } = await setup();
      const username = `Srp.${randomUUID()}@example.com`;
      const userId = await newUser(
        { username, email: username },
        { publicKey: "pk", encryptedPrivateKey: "epk", salt: "salt", verifier: "verifier" }
      );
      await newUser({ username: `no-keys-${username}` });

      // Action
      const keys = await userStore.listPasswordHandshakeKeys(username.toLowerCase());
      const saved = await userStore.saveSrpHandshake({ userId, clientPublicKey: "client", serverPrivateKey: "server" });
      const missing = await userStore.saveSrpHandshake({
        userId: randomUUID(),
        clientPublicKey: "client",
        serverPrivateKey: "server"
      });

      // Assert
      expect(keys).toEqual([
        { userId, username, isAccepted: true, authMethods: [AuthMethod.EMAIL], salt: "salt", verifier: "verifier" }
      ]);
      expect(saved).toEqual({ salt: "salt" });
      expect(missing).toBeNull();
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
    test("should find an alias by its external id, in one org or any, by its user, and by id for its user", async () => {
      // Setup
      const { userAliasStore, newUser, newOrg } = await setup();
      const [userId, orgId, otherOrgId] = [await newUser(), await newOrg(), await newOrg()];
      const externalId = `subject-${randomUUID()}`;
      const alias = await userAliasStore.insert(
        UserAlias.create({
          userId,
          aliasType: UserAliasType.OIDC,
          externalId,
          emails: ["a@example.com"],
          orgId,
          isEmailVerified: false
        })
      );

      // Action
      const inOrg = await userAliasStore.findByExternalId({ externalId, aliasType: UserAliasType.OIDC, orgId });
      const inOtherOrg = await userAliasStore.findByExternalId({
        externalId,
        aliasType: UserAliasType.OIDC,
        orgId: otherOrgId
      });
      const inAnyOrg = await userAliasStore.findByExternalId({ externalId, aliasType: UserAliasType.OIDC });
      const otherType = await userAliasStore.findByExternalId({ externalId, aliasType: UserAliasType.SAML, orgId });
      const byUser = await userAliasStore.findAnyByUserId(userId);
      const ofUser = await userAliasStore.findOfUser({ id: alias.id, userId });
      const ofOtherUser = await userAliasStore.findOfUser({ id: alias.id, userId: await newUser() });

      // Assert
      expect(inOrg?.toJSON()).toMatchObject({ id: alias.id, userId, orgId, emails: ["a@example.com"] });
      expect(inOtherOrg).toBeNull();
      expect(inAnyOrg?.id).toBe(alias.id);
      expect(ofUser?.id).toBe(alias.id);
      expect(ofOtherUser).toBeNull();
      expect(otherType).toBeNull();
      expect(byUser?.id).toBe(alias.id);
      expect(await userAliasStore.findAnyByUserId(await newUser())).toBeNull();
    });

    test("should refuse a second social alias for one provider account and allow a second SSO alias", async () => {
      // Setup
      const { userAliasStore, newUser, newOrg } = await setup();
      const [userId, otherUserId, orgId] = [await newUser(), await newUser(), await newOrg()];
      const externalId = `subject-${randomUUID()}`;
      const alias = (aliasType: UserAliasType, forUserId: string, aliasOrgId: string | null) =>
        UserAlias.create({
          userId: forUserId,
          aliasType,
          externalId,
          emails: [],
          orgId: aliasOrgId,
          isEmailVerified: true
        });
      await userAliasStore.insert(alias(UserAliasType.GITHUB, userId, null));
      await userAliasStore.insert(alias(UserAliasType.SAML, userId, orgId));

      // Action
      const social = userAliasStore.insert(alias(UserAliasType.GITHUB, otherUserId, null));
      const sso = userAliasStore.insert(alias(UserAliasType.SAML, otherUserId, orgId));

      // Assert
      await expect(social).rejects.toThrow(StateConflictError);
      await expect(sso).resolves.toBeDefined();
    });

    test("should list only SSO aliases in the given orgs with the given external ids", async () => {
      // Setup
      const { userAliasStore, newUser, newOrg } = await setup();
      const [userId, orgId, otherOrgId] = [await newUser(), await newOrg(), await newOrg()];
      const externalId = `upn-${randomUUID()}`;
      const insert = (aliasType: UserAliasType, aliasOrgId: string | null, id = externalId) =>
        userAliasStore.insert(
          UserAlias.create({ userId, aliasType, externalId: id, emails: [], orgId: aliasOrgId, isEmailVerified: true })
        );
      const saml = await insert(UserAliasType.SAML, orgId);
      await insert(UserAliasType.LDAP, otherOrgId);
      await insert(UserAliasType.GOOGLE, null);
      await insert(UserAliasType.OIDC, orgId, `other-${randomUUID()}`);

      // Action
      const aliases = await userAliasStore.listBySsoExternalIds({ externalIds: [externalId], orgIds: [orgId] });

      // Assert
      expect(aliases.map((alias) => alias.id)).toEqual([saml.id]);
    });

    test("should list only the verified aliases of the given type held by the given users", async () => {
      // Setup
      const { userAliasStore, newUser, newOrg } = await setup();
      const [userId, otherUserId, outsiderId, orgId] = [
        await newUser(),
        await newUser(),
        await newUser(),
        await newOrg()
      ];
      const insert = (
        forUserId: string,
        aliasType: UserAliasType,
        isEmailVerified: boolean,
        aliasOrgId = null as string | null
      ) =>
        userAliasStore.insert(
          UserAlias.create({
            userId: forUserId,
            aliasType,
            externalId: `external-${randomUUID()}`,
            emails: [],
            orgId: aliasOrgId,
            isEmailVerified
          })
        );
      const github = await insert(userId, UserAliasType.GITHUB, true);
      const otherGithub = await insert(otherUserId, UserAliasType.GITHUB, true);
      await insert(otherUserId, UserAliasType.SAML, true, orgId);
      await insert(outsiderId, UserAliasType.GITHUB, true);
      const unverifiedUserId = await newUser();
      await insert(unverifiedUserId, UserAliasType.GITHUB, false);

      // Action
      const aliases = await userAliasStore.listVerifiedByUserIds({
        userIds: [userId, otherUserId, unverifiedUserId],
        aliasType: UserAliasType.GITHUB
      });

      // Assert
      expect(aliases.map((alias) => alias.id).sort()).toEqual([github.id, otherGithub.id].sort());
    });

    test("should save the verification and the emails of an alias", async () => {
      // Setup
      const { userAliasStore, newUser, newOrg } = await setup();
      const [userId, orgId] = [await newUser(), await newOrg()];
      const alias = await userAliasStore.insert(
        UserAlias.create({
          userId,
          aliasType: UserAliasType.SAML,
          externalId: `subject-${randomUUID()}`,
          emails: ["old@example.com"],
          orgId,
          isEmailVerified: false
        })
      );
      alias.markEmailVerified();

      // Action
      await userAliasStore.saveEmailVerified(alias);
      const verified = await userAliasStore.findAnyByUserId(userId);
      alias.replaceEmails(["new@example.com"], false);
      await userAliasStore.saveEmails(alias);

      // Assert
      expect(verified?.toJSON()).toMatchObject({ isEmailVerified: true, emails: ["old@example.com"] });
      expect((await userAliasStore.findAnyByUserId(userId))?.toJSON()).toMatchObject({
        isEmailVerified: false,
        emails: ["new@example.com"]
      });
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
