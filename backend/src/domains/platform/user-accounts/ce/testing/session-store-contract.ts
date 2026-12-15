import { randomUUID } from "node:crypto";

import { TokenType } from "../models/one-time-token";
import { TOneTimeTokenStore, TSessionStore } from "../services/dependencies";
import { InMemoryOneTimeTokenStore } from "./in-memory-one-time-token-store";
import { InMemorySessionStore } from "./in-memory-session-store";

// Tokens and sessions hang off users (and tokens off orgs), so each backend creates its own.
export type TSessionStoreFixture = {
  sessionStore: TSessionStore;
  oneTimeTokenStore: TOneTimeTokenStore;
  newUser: () => Promise<string>;
  newOrg: () => Promise<string>;
  setLastUsed: (sessionId: string, lastUsed: Date) => Promise<void>;
};

export const inMemorySessionStoreFixture = async (): Promise<TSessionStoreFixture> => {
  const sessionStore = new InMemorySessionStore();
  return {
    sessionStore,
    oneTimeTokenStore: new InMemoryOneTimeTokenStore(),
    newUser: async () => randomUUID(),
    newOrg: async () => randomUUID(),
    setLastUsed: async (sessionId, lastUsed) => sessionStore.touch(sessionId, lastUsed)
  };
};

const device = (userId: string, userAgent = "agent") => ({ userId, ip: "127.0.0.1", userAgent });

const tokenFor = (userId: string, orgId: string | null, overrides: { type?: TokenType; triesLeft?: number } = {}) => ({
  type: overrides.type ?? TokenType.TOKEN_EMAIL_VERIFICATION,
  userId,
  orgId,
  tokenHash: `hash-${randomUUID()}`,
  expiresAt: new Date(Date.now() + 60_000),
  triesLeft: overrides.triesLeft
});

export const describeSessionStoreContract = (name: string, setup: () => Promise<TSessionStoreFixture>) => {
  describe(`SessionStore contract: ${name}`, () => {
    test("should insert a session at version 1 and find it by id and by device", async () => {
      // Setup
      const { sessionStore, newUser } = await setup();
      const userId = await newUser();

      // Action
      const inserted = await sessionStore.insert(device(userId));
      const byId = await sessionStore.findById({ id: inserted.id, userId });
      const byDevice = await sessionStore.findByDevice(device(userId));
      const otherUser = await sessionStore.findById({ id: inserted.id, userId: randomUUID() });
      const byIdAlone = await sessionStore.findByIdForAnyUser(inserted.id);
      const missing = await sessionStore.findByIdForAnyUser(randomUUID());

      // Assert
      expect(inserted.accessVersion).toBe(1);
      expect(inserted.refreshVersion).toBe(1);
      expect(byId?.id).toBe(inserted.id);
      expect(byIdAlone?.toJSON()).toEqual(byId?.toJSON());
      expect(byIdAlone?.createdAt).toBeInstanceOf(Date);
      expect(missing).toBeNull();
      expect(byDevice?.id).toBe(inserted.id);
      expect(otherUser).toBeNull();
    });

    test("should page a device's sessions by id, leaving out other devices", async () => {
      // Setup
      const { sessionStore, newUser } = await setup();
      const userId = await newUser();
      const sessions = await Promise.all([1, 2, 3].map(() => sessionStore.insert(device(userId))));
      await sessionStore.insert(device(userId, "other agent"));
      await sessionStore.insert({ ...device(userId), ip: "10.0.0.1" });
      await sessionStore.insert(device(await newUser()));
      const ids = sessions.map(({ id }) => id).sort();

      // Action
      const first = await sessionStore.pageByDevice(device(userId), { limit: 2 });
      const second = await sessionStore.pageByDevice(device(userId), { afterId: first[1].id, limit: 2 });

      // Assert
      expect(first.map(({ id }) => id)).toEqual(ids.slice(0, 2));
      expect(second.map(({ id }) => id)).toEqual(ids.slice(2));
    });

    test("should mark a session used only when it was last used before the cutoff", async () => {
      // Setup
      const { sessionStore, newUser, setLastUsed } = await setup();
      const userId = await newUser();
      const stale = await sessionStore.insert(device(userId, "stale"));
      const fresh = await sessionStore.insert(device(userId, "fresh"));
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
      const oneMinuteAgo = new Date(Date.now() - 60 * 1000);
      await setLastUsed(stale.id, tenMinutesAgo);
      await setLastUsed(fresh.id, oneMinuteAgo);
      const cutoff = new Date(Date.now() - 5 * 60 * 1000);

      // Action
      await sessionStore.markUsed(stale.id, cutoff);
      await sessionStore.markUsed(fresh.id, cutoff);

      // Assert
      expect((await sessionStore.findById({ id: stale.id, userId }))?.lastUsed.getTime()).toBeGreaterThan(
        cutoff.getTime()
      );
      expect((await sessionStore.findById({ id: fresh.id, userId }))?.lastUsed.getTime()).toBe(oneMinuteAgo.getTime());
    });

    test("should bump both versions when signing a session out", async () => {
      // Setup
      const { sessionStore, newUser } = await setup();
      const userId = await newUser();
      const session = await sessionStore.insert(device(userId));

      // Action
      const bumped = await sessionStore.bumpVersions({ id: session.id, userId });
      const missing = await sessionStore.bumpVersions({ id: randomUUID(), userId });

      // Assert
      expect(bumped?.accessVersion).toBe(2);
      expect(bumped?.refreshVersion).toBe(2);
      expect(missing).toBeNull();
    });

    test("should advance the refresh version only from the expected one", async () => {
      // Setup
      const { sessionStore, newUser } = await setup();
      const userId = await newUser();
      const session = await sessionStore.insert(device(userId));

      // Action
      const first = await sessionStore.advanceRefreshVersion({ id: session.id, userId, expectedRefreshVersion: 1 });
      const stale = await sessionStore.advanceRefreshVersion({ id: session.id, userId, expectedRefreshVersion: 1 });
      const found = await sessionStore.findById({ id: session.id, userId });

      // Assert
      expect(first).toEqual({ id: session.id, refreshVersion: 2 });
      expect(stale).toBeNull();
      expect(found?.refreshVersion).toBe(2);
      expect(found?.accessVersion).toBe(1);
    });

    test("should page a user's sessions most recently used first, with ties in a stable order", async () => {
      // Setup
      const { sessionStore, newUser, setLastUsed } = await setup();
      const [userId, otherUserId] = await Promise.all([newUser(), newUser()]);
      const sameTime = new Date(Date.now() - 60_000);
      const sessions = await Promise.all(["a", "b", "c"].map((agent) => sessionStore.insert(device(userId, agent))));
      await Promise.all(sessions.map((session) => setLastUsed(session.id, sameTime)));
      const newest = await sessionStore.insert(device(userId, "newest"));
      await sessionStore.insert(device(otherUserId));

      // Action
      const first = await sessionStore.pageByUser(userId, { offset: 0, limit: 2 });
      const second = await sessionStore.pageByUser(userId, { offset: 2, limit: 2 });

      // Assert
      const tied = sessions.map((session) => session.id).sort();
      expect(first.sessions.map((session) => session.id)).toEqual([newest.id, tied[0]]);
      expect(second.sessions.map((session) => session.id)).toEqual([tied[1], tied[2]]);
      expect(first.totalCount).toBe(4);
      expect(second.totalCount).toBe(4);
    });

    test("should delete one session, a user's sessions, or every session of a user agent", async () => {
      // Setup
      const { sessionStore, newUser } = await setup();
      const [userId, otherUserId] = await Promise.all([newUser(), newUser()]);
      const userAgent = `oauth-client-${randomUUID()}`;
      const kept = await sessionStore.insert(device(userId, "browser"));
      const one = await sessionStore.insert(device(userId, "cli"));
      await sessionStore.insert(device(userId, userAgent));
      await sessionStore.insert(device(otherUserId, userAgent));
      const otherUsers = await sessionStore.insert(device(otherUserId, "browser"));

      // Action
      const deletedOne = await sessionStore.delete({ userId, id: one.id });
      const deletedByAgent = await sessionStore.deleteByUserAgent(userAgent);
      const remaining = await sessionStore.listByUser(userId);
      const deletedAll = await sessionStore.delete({ userId: otherUserId });

      // Assert
      expect(deletedOne.map((session) => session.id)).toEqual([one.id]);
      expect(deletedByAgent).toHaveLength(2);
      expect(remaining.map((session) => session.id)).toEqual([kept.id]);
      expect(deletedAll.map((session) => session.id)).toEqual([otherUsers.id]);
    });
  });

  describe(`OneTimeTokenStore contract: ${name}`, () => {
    test("should find a token by type, user and org, a null org included", async () => {
      // Setup
      const { oneTimeTokenStore, newUser, newOrg } = await setup();
      const [userId, orgId] = await Promise.all([newUser(), newOrg()]);
      const unscoped = tokenFor(userId, null);
      const scoped = tokenFor(userId, orgId);
      await oneTimeTokenStore.insertMany([unscoped, scoped]);

      // Action
      const foundUnscoped = await oneTimeTokenStore.find({ type: unscoped.type, userId, orgId: null });
      const foundScoped = await oneTimeTokenStore.find({ type: scoped.type, userId, orgId });
      const otherType = await oneTimeTokenStore.find({ type: TokenType.TOKEN_EMAIL_MFA, userId, orgId: null });

      // Assert
      expect(foundUnscoped?.tokenHash).toBe(unscoped.tokenHash);
      expect(foundScoped?.tokenHash).toBe(scoped.tokenHash);
      expect(otherType).toBeNull();
    });

    test("should delete a token and return it, leaving other orgs' tokens", async () => {
      // Setup
      const { oneTimeTokenStore, newUser, newOrg } = await setup();
      const [userId, orgId, otherOrgId] = await Promise.all([newUser(), newOrg(), newOrg()]);
      const token = tokenFor(userId, orgId);
      await oneTimeTokenStore.insertMany([token, tokenFor(userId, otherOrgId)]);

      // Action
      const deleted = await oneTimeTokenStore.delete({ type: token.type, userId, orgId });
      const other = await oneTimeTokenStore.find({ type: token.type, userId, orgId: otherOrgId });

      // Assert
      expect(deleted.map((row) => row.tokenHash)).toEqual([token.tokenHash]);
      expect(other).not.toBeNull();
    });

    test("should delete many tokens by key in one call", async () => {
      // Setup
      const { oneTimeTokenStore, newUser, newOrg } = await setup();
      const [first, second, orgId] = await Promise.all([newUser(), newUser(), newOrg()]);
      const type = TokenType.TOKEN_EMAIL_ORG_INVITATION;
      await oneTimeTokenStore.insertMany([tokenFor(first, orgId, { type }), tokenFor(second, orgId, { type })]);

      // Action
      await oneTimeTokenStore.deleteMany([{ type, userId: first, orgId }]);

      // Assert
      expect(await oneTimeTokenStore.find({ type, userId: first, orgId })).toBeNull();
      expect(await oneTimeTokenStore.find({ type, userId: second, orgId })).not.toBeNull();
    });

    test("should decrement the tries of the token in that org only", async () => {
      // Setup
      const { oneTimeTokenStore, newUser, newOrg } = await setup();
      const [userId, orgId] = await Promise.all([newUser(), newOrg()]);
      await oneTimeTokenStore.insertMany([
        tokenFor(userId, null, { triesLeft: 3 }),
        tokenFor(userId, orgId, { triesLeft: 3 })
      ]);

      // Action
      await oneTimeTokenStore.decrementTries({ type: TokenType.TOKEN_EMAIL_VERIFICATION, userId, orgId: null });

      // Assert
      const unscoped = await oneTimeTokenStore.find({ type: TokenType.TOKEN_EMAIL_VERIFICATION, userId, orgId: null });
      const scoped = await oneTimeTokenStore.find({ type: TokenType.TOKEN_EMAIL_VERIFICATION, userId, orgId });
      expect(unscoped?.toJSON().triesLeft).toBe(2);
      expect(scoped?.toJSON().triesLeft).toBe(3);
    });
  });
};
