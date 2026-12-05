import { randomUUID } from "node:crypto";

import { OrgMembershipStatus } from "@app/db/schemas";

import { AuthorizationClient } from "../models/authorization-client";
import { OauthAuthorization, OauthAuthorizationResource } from "../models/oauth-authorization";
import { TOauthAuthorizationStore } from "../services/dependencies";
import { InMemoryOauthAuthorizationStore } from "./in-memory-oauth-authorization-store";

export type TAuthorizationTestUser = {
  email?: string;
  username?: string;
  firstName?: string | null;
  lastName?: string | null;
};

export type TAuthorizationTestMembership = {
  isActive?: boolean;
  status?: OrgMembershipStatus;
  viaGroup?: boolean;
};

// The rows a recorded grant joins belong to other domains, so each backend creates them its own way.
export type TOauthAuthorizationStoreFixture = {
  oauthAuthorizationStore: TOauthAuthorizationStore;
  newOrg: () => Promise<string>;
  newUser: (user?: TAuthorizationTestUser) => Promise<string>;
  newSession: (userId: string, session?: { clientId?: string; lastUsed?: Date }) => Promise<string>;
  deleteSession: (sessionId: string) => Promise<void>;
  addMember: (orgId: string, userId: string, membership?: TAuthorizationTestMembership) => Promise<void>;
};

type TMemoryMembership = { orgId: string; userId: string; direct: boolean; isActive: boolean; status: string | null };

export const inMemoryOauthAuthorizationStoreFixture = async (): Promise<TOauthAuthorizationStoreFixture> => {
  const orgs = new Set<string>();
  const users = new Map<
    string,
    { id: string; email: string | null; username: string; firstName: string | null; lastName: string | null }
  >();
  const sessions = new Map<string, { userId: string; userAgent: string | null; createdAt: Date; lastUsed: Date }>();
  const memberships: TMemoryMembership[] = [];

  // A direct membership decides over the groups, as Postgres's CASE does.
  const isOrgMember = async (orgId: string, userId: string) => {
    const reaching = memberships.filter(
      (membership) =>
        membership.orgId === orgId &&
        membership.userId === userId &&
        (membership.status === OrgMembershipStatus.Accepted || membership.status === null)
    );
    const direct = reaching.filter((membership) => membership.direct);
    return (direct.length ? direct : reaching).some((membership) => membership.isActive);
  };

  return {
    oauthAuthorizationStore: new InMemoryOauthAuthorizationStore({
      findSession: async (sessionId) => sessions.get(sessionId) ?? null,
      findUser: async (userId) => users.get(userId) ?? null,
      orgExists: async (orgId) => orgs.has(orgId),
      isOrgMember
    }),
    newOrg: async () => {
      const id = randomUUID();
      orgs.add(id);
      return id;
    },
    newUser: async (user = {}) => {
      const id = randomUUID();
      const email = user.email ?? `${id}@example.com`;
      users.set(id, {
        id,
        email,
        username: user.username ?? email,
        firstName: user.firstName === undefined ? "Test" : user.firstName,
        lastName: user.lastName === undefined ? id : user.lastName
      });
      return id;
    },
    newSession: async (userId, { clientId = "https://claude.example.com/oauth/metadata.json", lastUsed } = {}) => {
      const id = randomUUID();
      const now = new Date();
      sessions.set(id, {
        userId,
        userAgent: `${AuthorizationClient.SESSION_USER_AGENT_PREFIX}${clientId}`,
        createdAt: now,
        lastUsed: lastUsed ?? now
      });
      return id;
    },
    deleteSession: async (sessionId) => {
      sessions.delete(sessionId);
    },
    addMember: async (
      orgId,
      userId,
      { isActive = true, status = OrgMembershipStatus.Accepted, viaGroup = false } = {}
    ) => {
      memberships.push({ orgId, userId, direct: !viaGroup, isActive, status });
    }
  };
};

const mcpAuthorization = (
  sessionId: string,
  orgId: string,
  overrides: { clientName?: string; scopes?: string[] } = {}
) =>
  OauthAuthorization.create({
    sessionId,
    orgId,
    clientName: overrides.clientName ?? "Claude",
    scopes: overrides.scopes ?? ["secrets:describe"],
    resource: OauthAuthorizationResource.Mcp
  });

const page = { resource: OauthAuthorizationResource.Mcp, offset: 0, limit: 20 };

export const describeOauthAuthorizationStoreContract = (
  name: string,
  setup: () => Promise<TOauthAuthorizationStoreFixture>
) => {
  describe(`OauthAuthorizationStore contract: ${name}`, () => {
    test("should record a grant and find it in its org with its session and user", async () => {
      // Setup
      const { oauthAuthorizationStore, newOrg, newUser, newSession, addMember } = await setup();
      const [orgId, otherOrgId] = await Promise.all([newOrg(), newOrg()]);
      const userId = await newUser({ email: "ava@example.com", username: "ava", firstName: "Ava", lastName: "Chen" });
      await addMember(orgId, userId);
      const sessionId = await newSession(userId, { clientId: "https://claude.example.com/oauth/metadata.json" });
      await oauthAuthorizationStore.insert(mcpAuthorization(sessionId, orgId, { scopes: ["secrets:read"] }));

      // Action
      const found = await oauthAuthorizationStore.findOneInOrg({
        orgId,
        sessionId,
        resource: OauthAuthorizationResource.Mcp
      });
      const inOtherOrg = await oauthAuthorizationStore.findOneInOrg({
        orgId: otherOrgId,
        sessionId,
        resource: OauthAuthorizationResource.Mcp
      });

      // Assert
      expect(found).toMatchObject({
        id: sessionId,
        clientName: "Claude",
        scopes: ["secrets:read"],
        sessionUserAgent: "Infisical OAuth - https://claude.example.com/oauth/metadata.json",
        userId,
        email: "ava@example.com",
        username: "ava",
        firstName: "Ava",
        lastName: "Chen",
        isOrgMember: true
      });
      expect(found?.createdAt).toBeInstanceOf(Date);
      expect(found?.lastUsedAt).toBeInstanceOf(Date);
      expect(inOtherOrg).toBeNull();
    });

    test("should leave a session's existing grant alone when recording one only if missing", async () => {
      // Setup
      const { oauthAuthorizationStore, newOrg, newUser, newSession } = await setup();
      const orgId = await newOrg();
      const sessionId = await newSession(await newUser());
      await oauthAuthorizationStore.insert(mcpAuthorization(sessionId, orgId, { clientName: "Claude" }));

      // Action
      const isRecorded = await oauthAuthorizationStore.insertIfMissing(
        mcpAuthorization(sessionId, orgId, { clientName: "client.example.com" })
      );

      // Assert
      expect(isRecorded).toBe(true);
      expect(
        await oauthAuthorizationStore.findOneInOrg({ orgId, sessionId, resource: OauthAuthorizationResource.Mcp })
      ).toMatchObject({ clientName: "Claude" });
    });

    test("should record a missing grant, and refuse one for a session or org that is gone", async () => {
      // Setup
      const { oauthAuthorizationStore, newOrg, newUser, newSession, deleteSession } = await setup();
      const orgId = await newOrg();
      const userId = await newUser();
      const sessionId = await newSession(userId);
      const goneSessionId = await newSession(userId);
      await deleteSession(goneSessionId);

      // Action
      const recorded = await oauthAuthorizationStore.insertIfMissing(mcpAuthorization(sessionId, orgId));
      const goneSession = await oauthAuthorizationStore.insertIfMissing(mcpAuthorization(goneSessionId, orgId));
      const goneOrg = await oauthAuthorizationStore.insertIfMissing(
        mcpAuthorization(await newSession(userId), randomUUID())
      );

      // Assert
      expect(recorded).toBe(true);
      expect(goneSession).toBe(false);
      expect(goneOrg).toBe(false);
      expect((await oauthAuthorizationStore.findByOrg({ orgId, ...page })).totalCount).toBe(1);
    });

    test("should tell which of the sessions have a grant, in any org", async () => {
      // Setup
      const { oauthAuthorizationStore, newOrg, newUser, newSession } = await setup();
      const [orgId, otherOrgId] = await Promise.all([newOrg(), newOrg()]);
      const userId = await newUser();
      const [recorded, recordedElsewhere, unrecorded] = await Promise.all([1, 2, 3].map(() => newSession(userId)));
      await oauthAuthorizationStore.insert(mcpAuthorization(recorded, orgId));
      await oauthAuthorizationStore.insert(mcpAuthorization(recordedElsewhere, otherOrgId));

      // Action
      const found = await oauthAuthorizationStore.listRecordedSessionIds([recorded, recordedElsewhere, unrecorded]);

      // Assert
      expect([...found].sort()).toEqual([recorded, recordedElsewhere].sort());
      expect(await oauthAuthorizationStore.listRecordedSessionIds([])).toEqual([]);
    });

    test("should drop a grant with its session", async () => {
      // Setup
      const { oauthAuthorizationStore, newOrg, newUser, newSession, deleteSession } = await setup();
      const orgId = await newOrg();
      const sessionId = await newSession(await newUser());
      await oauthAuthorizationStore.insert(mcpAuthorization(sessionId, orgId));

      // Action
      await deleteSession(sessionId);

      // Assert
      expect(
        await oauthAuthorizationStore.findOneInOrg({ orgId, sessionId, resource: OauthAuthorizationResource.Mcp })
      ).toBeNull();
      expect(await oauthAuthorizationStore.findByOrg({ orgId, ...page })).toEqual({
        authorizations: [],
        totalCount: 0
      });
    });

    test("should list an org's grants most recently used first, a page at a time, with the total", async () => {
      // Setup
      const { oauthAuthorizationStore, newOrg, newUser, newSession } = await setup();
      const [orgId, otherOrgId] = await Promise.all([newOrg(), newOrg()]);
      const userId = await newUser();
      const now = Date.now();
      const oldest = await newSession(userId, { lastUsed: new Date(now - 3 * 60_000) });
      const newest = await newSession(userId, { lastUsed: new Date(now - 60_000) });
      const middle = await newSession(userId, { lastUsed: new Date(now - 2 * 60_000) });
      const elsewhere = await newSession(userId);
      await oauthAuthorizationStore.insert(mcpAuthorization(oldest, orgId));
      await oauthAuthorizationStore.insert(mcpAuthorization(newest, orgId));
      await oauthAuthorizationStore.insert(mcpAuthorization(middle, orgId));
      await oauthAuthorizationStore.insert(mcpAuthorization(elsewhere, otherOrgId));

      // Action
      const first = await oauthAuthorizationStore.findByOrg({ orgId, ...page, limit: 2 });
      const second = await oauthAuthorizationStore.findByOrg({ orgId, ...page, offset: 2, limit: 2 });

      // Assert
      expect(first.authorizations.map(({ id }) => id)).toEqual([newest, middle]);
      expect(second.authorizations.map(({ id }) => id)).toEqual([oldest]);
      expect(first.totalCount).toBe(3);
      expect(second.totalCount).toBe(3);
    });

    test("should break a tie in last use by session id", async () => {
      // Setup
      const { oauthAuthorizationStore, newOrg, newUser, newSession } = await setup();
      const orgId = await newOrg();
      const userId = await newUser();
      const lastUsed = new Date(Date.now() - 60_000);
      const sessionIds = await Promise.all([1, 2, 3].map(() => newSession(userId, { lastUsed })));
      await Promise.all(
        sessionIds.map((sessionId) => oauthAuthorizationStore.insert(mcpAuthorization(sessionId, orgId)))
      );

      // Action
      const { authorizations } = await oauthAuthorizationStore.findByOrg({ orgId, ...page });

      // Assert
      expect(authorizations.map(({ id }) => id)).toEqual([...sessionIds].sort());
    });

    test.each([
      { case: "the user's email", search: "AVAMAIL" },
      { case: "the user's username", search: "ava-chen" },
      { case: "the user's full name", search: "ava chen" },
      { case: "the client's name", search: "claude code" },
      { case: "the client ID", search: "claude.example.com" }
    ])("should find a grant by $case", async ({ search }) => {
      // Setup
      const { oauthAuthorizationStore, newOrg, newUser, newSession } = await setup();
      const orgId = await newOrg();
      const ava = await newUser({
        email: `ava-${randomUUID()}@avamail.test`,
        username: `ava-chen-${randomUUID()}`,
        firstName: "Ava",
        lastName: "Chen"
      });
      const bo = await newUser({ email: `bo-${randomUUID()}@corp.test`, firstName: "Bo", lastName: "Li" });
      const match = await newSession(ava, { clientId: "https://claude.example.com/oauth/metadata.json" });
      await oauthAuthorizationStore.insert(mcpAuthorization(match, orgId, { clientName: "Claude Code" }));
      await oauthAuthorizationStore.insert(
        mcpAuthorization(await newSession(bo, { clientId: "https://cursor.test/oauth.json" }), orgId, {
          clientName: "Cursor"
        })
      );

      // Action
      const { authorizations, totalCount } = await oauthAuthorizationStore.findByOrg({ orgId, ...page, search });

      // Assert
      expect(authorizations.map(({ id }) => id)).toEqual([match]);
      expect(totalCount).toBe(1);
    });

    test("should search the client ID only, not the session label's prefix", async () => {
      // Setup
      const { oauthAuthorizationStore, newOrg, newUser, newSession } = await setup();
      const orgId = await newOrg();
      const sessionId = await newSession(await newUser(), { clientId: "https://claude.example.com/oauth.json" });
      await oauthAuthorizationStore.insert(mcpAuthorization(sessionId, orgId));

      // Action
      const { totalCount } = await oauthAuthorizationStore.findByOrg({ orgId, ...page, search: "Infisical OAuth" });

      // Assert
      expect(totalCount).toBe(0);
    });

    test.each([
      { case: "an active direct member", memberships: [{}], expected: true },
      { case: "a deactivated direct member", memberships: [{ isActive: false }], expected: false },
      { case: "an invited member", memberships: [{ status: OrgMembershipStatus.Invited }], expected: false },
      { case: "a member through a group", memberships: [{ viaGroup: true }], expected: true },
      {
        case: "a deactivated direct member who is also in a group",
        memberships: [{ isActive: false }, { viaGroup: true }],
        expected: false
      },
      { case: "someone removed from the org", memberships: [], expected: false }
    ])("should report whether the user is still a member: $case", async ({ memberships, expected }) => {
      // Setup
      const { oauthAuthorizationStore, newOrg, newUser, newSession, addMember } = await setup();
      const orgId = await newOrg();
      const userId = await newUser();
      await memberships.reduce<Promise<void>>(
        (previous, membership) => previous.then(() => addMember(orgId, userId, membership)),
        Promise.resolve()
      );
      const sessionId = await newSession(userId);
      await oauthAuthorizationStore.insert(mcpAuthorization(sessionId, orgId));

      // Action
      const { authorizations } = await oauthAuthorizationStore.findByOrg({ orgId, ...page });

      // Assert
      expect(authorizations).toHaveLength(1);
      expect(authorizations[0].isOrgMember).toBe(expected);
    });
  });
};
