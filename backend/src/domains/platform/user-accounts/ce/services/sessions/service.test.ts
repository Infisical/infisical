import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  AuthenticationRefusedError,
  DependencyTimeoutError,
  EntityNotFoundError,
  PermissionDeniedError
} from "@app/domains/lib/errors";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { AuthMethod, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { OauthDelegationMode } from "@app/lib/auth/oauth";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import type { AuthModeJwtTokenPayload, AuthModeRefreshJwtTokenPayload } from "@app/services/auth/auth-type";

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

const arrange = () => {
  let clockMs = 1_700_000_000_000;
  const keyStore = new InMemoryKeyStore(() => clockMs);
  const accessControl = buildAccessControl();
  const { organizationStore, orgPermissionService, actorContextService } = buildOrganizations(accessControl);
  const organizationsService = new FakeOrganizationsService();
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    actorContextService,
    organizationsService,
    keyStore
  });
  const user = accounts.userStore.add();

  const orgMember = async (
    orgId: string,
    { isActive = true, status }: { isActive?: boolean; status?: OrgMembershipStatus } = {}
  ) =>
    accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId: user.id },
      isActive,
      status
    });

  const rootOrg = () => {
    const org = actorOrg();
    organizationStore.add(org);
    return org;
  };

  const subOrgOf = (rootId: string) => {
    const org = actorOrg({ rootOrgId: rootId, parentOrgId: rootId });
    organizationStore.add(org);
    return org;
  };

  const accessToken = async (claims: Partial<AuthModeJwtTokenPayload> = {}): Promise<AuthModeJwtTokenPayload> => {
    const session = await accounts.sessionService.createSession({ userId: user.id, ip: "127.0.0.1", userAgent: "ua" });
    return {
      authTokenType: AuthTokenType.ACCESS_TOKEN,
      authMethod: AuthMethod.EMAIL,
      userId: user.id,
      tokenVersionId: session.id,
      accessVersion: session.accessVersion,
      ...claims
    };
  };

  return {
    ...accounts,
    accessControl,
    organizationStore,
    organizationsService,
    user,
    orgMember,
    rootOrg,
    subOrgOf,
    accessToken,
    advanceSeconds: (seconds: number) => {
      clockMs += seconds * 1000;
    }
  };
};

const refreshClaims = (decoded: Partial<AuthModeRefreshJwtTokenPayload>): AuthModeRefreshJwtTokenPayload => ({
  authTokenType: AuthTokenType.REFRESH_TOKEN,
  authMethod: AuthMethod.EMAIL,
  userId: "",
  tokenVersionId: "",
  refreshVersion: 1,
  ...decoded
});

describe("SessionService.authenticateAccessToken org scope", () => {
  test("should resolve a sub-org token to the sub-org when root and sub-org memberships are active", async () => {
    // Setup
    const { sessionService, rootOrg, subOrgOf, orgMember, accessToken } = arrange();
    const root = rootOrg();
    const sub = subOrgOf(root.id);
    await orgMember(root.id);
    await orgMember(sub.id);

    // Action
    const result = await sessionService.authenticateAccessToken(
      await accessToken({ organizationId: root.id, subOrganizationId: sub.id })
    );

    // Assert
    expect(result).toMatchObject({ orgId: sub.id, rootOrgId: root.id, parentOrgId: root.id, orgName: sub.name });
  });

  test("should refuse a sub-org token when the root membership is inactive or gone", async () => {
    // Setup
    const { sessionService, rootOrg, subOrgOf, orgMember, accessToken } = arrange();
    const inactiveRoot = rootOrg();
    const inactiveSub = subOrgOf(inactiveRoot.id);
    await orgMember(inactiveRoot.id, { isActive: false });
    await orgMember(inactiveSub.id);
    const goneRoot = rootOrg();
    const goneSub = subOrgOf(goneRoot.id);
    await orgMember(goneSub.id);

    // Action
    const inactive = sessionService.authenticateAccessToken(
      await accessToken({ organizationId: inactiveRoot.id, subOrganizationId: inactiveSub.id })
    );
    const gone = sessionService.authenticateAccessToken(
      await accessToken({ organizationId: goneRoot.id, subOrganizationId: goneSub.id })
    );

    // Assert
    await expect(inactive).rejects.toThrow("User organization membership is inactive");
    await expect(inactive).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(gone).rejects.toThrow("User not member of organization");
  });

  test("should refuse a sub-org token when the sub-org membership is inactive", async () => {
    // Setup
    const { sessionService, rootOrg, subOrgOf, orgMember, accessToken } = arrange();
    const root = rootOrg();
    const sub = subOrgOf(root.id);
    await orgMember(root.id);
    await orgMember(sub.id, { isActive: false });

    // Action
    const result = sessionService.authenticateAccessToken(
      await accessToken({ organizationId: root.id, subOrganizationId: sub.id })
    );

    // Assert
    await expect(result).rejects.toThrow("User organization membership is inactive");
  });

  test("should refuse a sub-org claim equal to the org or under another root", async () => {
    // Setup
    const { sessionService, rootOrg, subOrgOf, orgMember, accessToken } = arrange();
    const root = rootOrg();
    const otherRoot = rootOrg();
    const foreignSub = subOrgOf(otherRoot.id);
    await orgMember(root.id);

    // Action
    const same = sessionService.authenticateAccessToken(
      await accessToken({ organizationId: root.id, subOrganizationId: root.id })
    );
    const foreign = sessionService.authenticateAccessToken(
      await accessToken({ organizationId: root.id, subOrganizationId: foreignSub.id })
    );

    // Assert
    await expect(same).rejects.toThrow("Sub-organization does not belong to the token's organization");
    await expect(foreign).rejects.toThrow("Sub-organization does not belong to the token's organization");
    await expect(foreign).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should refuse a token whose user is gone or not accepted as an invalid session", async () => {
    // Setup
    const { sessionService, userStore, accessToken, sessionStore } = arrange();
    const invited = userStore.add({ isAccepted: false });
    const session = await sessionStore.insert({ userId: invited.id, ip: "127.0.0.1", userAgent: "ua" });
    const token = await accessToken();

    // Action
    const notAccepted = sessionService.authenticateAccessToken({
      ...token,
      userId: invited.id,
      tokenVersionId: session.id,
      accessVersion: 1
    });
    const gone = sessionService.authenticateAccessToken({ ...token, accessVersion: 2 });

    // Assert
    await expect(notAccepted).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(notAccepted).rejects.toMatchObject({ name: "InvalidToken" });
    await expect(gone).rejects.toThrow("Your session is no longer valid, please re-authenticate");
  });

  test("should refuse a sub-org claim without an org claim, and keep a token with neither unscoped", async () => {
    // Setup
    const { sessionService, accessToken } = arrange();

    // Action
    const subOnly = sessionService.authenticateAccessToken(await accessToken({ subOrganizationId: "sub" }));
    const unscoped = await sessionService.authenticateAccessToken(await accessToken());

    // Assert
    await expect(subOnly).rejects.toBeInstanceOf(AuthenticationRefusedError);
    expect(unscoped).toMatchObject({ orgId: "", orgName: "", rootOrgId: "", parentOrgId: "", org: null });
  });

  test("should refuse a token for an org or sub-org that no longer exists with a 401 kind", async () => {
    // Setup
    const { sessionService, rootOrg, orgMember, accessToken } = arrange();
    const root = rootOrg();
    await orgMember(root.id);
    const missing = "6f1c2b3a-1111-4111-8111-111111111111";

    // Action
    const goneOrg = sessionService.authenticateAccessToken(await accessToken({ organizationId: missing }));
    const goneSub = sessionService.authenticateAccessToken(
      await accessToken({ organizationId: root.id, subOrganizationId: missing })
    );

    // Assert
    await expect(goneOrg).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(goneOrg).rejects.toThrow(`The organization with ID '${missing}' no longer exists. Log in again.`);
    await expect(goneSub).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(goneSub).rejects.toThrow(`The sub-organization with ID '${missing}' no longer exists. Log in again.`);
  });

  test("should accept a sub-org token while the root membership is still invited, unless it is deactivated", async () => {
    // Setup
    const { sessionService, rootOrg, subOrgOf, orgMember, accessToken } = arrange();
    const root = rootOrg();
    const sub = subOrgOf(root.id);
    await orgMember(root.id, { status: OrgMembershipStatus.Invited });
    await orgMember(sub.id);
    const deactivatedRoot = rootOrg();
    const deactivatedSub = subOrgOf(deactivatedRoot.id);
    await orgMember(deactivatedRoot.id, { status: OrgMembershipStatus.Invited, isActive: false });
    await orgMember(deactivatedSub.id);

    // Action
    const accepted = await sessionService.authenticateAccessToken(
      await accessToken({ organizationId: root.id, subOrganizationId: sub.id })
    );
    const refused = sessionService.authenticateAccessToken(
      await accessToken({ organizationId: deactivatedRoot.id, subOrganizationId: deactivatedSub.id })
    );

    // Assert
    expect(accepted.orgId).toBe(sub.id);
    await expect(refused).rejects.toThrow("User organization membership is inactive");
  });

  test("should require an accepted membership for a root-scoped token", async () => {
    // Setup
    const { sessionService, rootOrg, orgMember, accessToken } = arrange();
    const root = rootOrg();
    await orgMember(root.id, { status: OrgMembershipStatus.Invited });

    // Action
    const result = sessionService.authenticateAccessToken(await accessToken({ organizationId: root.id }));

    // Assert
    await expect(result).rejects.toThrow("User not member of organization");
  });
});

describe("SessionService.assertRefreshTokenAccess", () => {
  test("should allow an active, unlocked member and refuse an inactive one", async () => {
    // Setup
    const { sessionService, user, rootOrg, orgMember } = arrange();
    const root = rootOrg();
    await orgMember(root.id);
    const inactive = rootOrg();
    await orgMember(inactive.id, { isActive: false });

    // Action
    const allowed = await sessionService.assertRefreshTokenAccess(
      refreshClaims({ userId: user.id, organizationId: root.id })
    );
    const refused = sessionService.assertRefreshTokenAccess(
      refreshClaims({ userId: user.id, organizationId: inactive.id })
    );

    // Assert
    expect(allowed.user.id).toBe(user.id);
    await expect(refused).rejects.toThrow("User organization membership is inactive");
  });

  test("should refuse a locked user, even without an org claim, and a temporary lock until it ends", async () => {
    // Setup
    const { sessionService, userStore } = arrange();
    const locked = userStore.add({ isLocked: true });
    const temporarilyLocked = userStore.add({ temporaryLockDateEnd: new Date(Date.now() + 60_000) });
    const lockEnded = userStore.add({ temporaryLockDateEnd: new Date(Date.now() - 60_000) });

    // Action
    const lockedResult = sessionService.assertRefreshTokenAccess(refreshClaims({ userId: locked.id }));
    const temporary = sessionService.assertRefreshTokenAccess(refreshClaims({ userId: temporarilyLocked.id }));
    const ended = await sessionService.assertRefreshTokenAccess(refreshClaims({ userId: lockEnded.id }));

    // Assert
    await expect(lockedResult).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(lockedResult).rejects.toThrow("Account is locked");
    await expect(temporary).rejects.toThrow("Account is locked");
    expect(ended.user.id).toBe(lockEnded.id);
  });

  test("should refuse a user who is not accepted, and an org that no longer exists, with a 401 kind", async () => {
    // Setup
    const { sessionService, userStore, user } = arrange();
    const invited = userStore.add({ isAccepted: false });

    // Action
    const notAccepted = sessionService.assertRefreshTokenAccess(refreshClaims({ userId: invited.id }));
    const goneOrg = sessionService.assertRefreshTokenAccess(
      refreshClaims({ userId: user.id, organizationId: "6f1c2b3a-1111-4111-8111-111111111111" })
    );

    // Assert
    await expect(notAccepted).rejects.toMatchObject({ name: "InvalidToken", message: "Invalid token" });
    await expect(goneOrg).rejects.toBeInstanceOf(AuthenticationRefusedError);
  });
});

describe("SessionService refresh token rotation", () => {
  const build = async () => {
    const built = arrange();
    const session = await built.sessionService.createSession({
      userId: built.user.id,
      ip: "127.0.0.1",
      userAgent: "ua"
    });
    const tokenAt = (refreshVersion: number) =>
      crypto.jwt().sign(
        {
          authTokenType: AuthTokenType.REFRESH_TOKEN,
          userId: built.user.id,
          tokenVersionId: session.id,
          refreshVersion
        },
        TEST_AUTH_SECRET
      );
    // Mirrors the refresh route: the rotated token, or undefined on a grace hit.
    const refresh = async (token: string) => {
      const verified = await built.sessionService.verifyRefreshToken(token);
      if (verified.isGraceHit) return undefined;
      const rotation = await built.sessionService.rotateRefreshToken(verified.decodedToken, verified.session);
      return rotation.isGraceHit ? undefined : rotation.newRefreshToken;
    };
    const current = () => built.sessionStore.findById({ id: session.id, userId: built.user.id });
    const graceKey = (version: number) => KeyStorePrefixes.RefreshTokenGrace(session.id, version);
    const signOut = () => built.sessionStore.bumpVersions({ id: session.id, userId: built.user.id });
    return { ...built, session, tokenAt, refresh, current, graceKey, signOut };
  };

  test("should read the session from the primary", async () => {
    // Setup
    const { sessionService, sessionStore, tokenAt } = await build();
    const findById = vi.spyOn(sessionStore, "findById");

    // Action
    await sessionService.verifyRefreshToken(tokenAt(1));

    // Assert
    expect(findById).toHaveBeenCalledWith(expect.anything(), { readFrom: ReadFrom.Primary });
  });

  test("should read grace entries from the key store primary, not a replica that may lag", async () => {
    // Setup
    const { refresh, tokenAt, keyStore, current } = await build();
    const original = tokenAt(1);
    await refresh(original);
    const getItem = vi.spyOn(keyStore, "getItem");

    // Action
    const graceHit = await refresh(original);

    // Assert
    expect(graceHit).toBeUndefined();
    expect(getItem).not.toHaveBeenCalled();
    expect(await current()).not.toBeNull();
  });

  test("should rotate a token held by two requests once, the loser being a grace hit", async () => {
    // Setup
    const { sessionService, tokenAt, current } = await build();
    const token = tokenAt(1);
    const first = await sessionService.verifyRefreshToken(token);
    const second = await sessionService.verifyRefreshToken(token);

    // Action
    const won = await sessionService.rotateRefreshToken(first.decodedToken, first.session);
    const lost = await sessionService.rotateRefreshToken(second.decodedToken, second.session);

    // Assert
    expect(first.isGraceHit).toBe(false);
    expect(second.isGraceHit).toBe(false);
    expect(won.isGraceHit).toBe(false);
    expect(lost.isGraceHit).toBe(true);
    expect((await current())?.refreshVersion).toBe(2);
  });

  test("should accept a request two rotations behind within the grace window", async () => {
    // Setup
    const { refresh, tokenAt, current } = await build();
    const original = tokenAt(1);
    const v2 = await refresh(original);
    await refresh(v2 as string);

    // Action
    const late = await refresh(original);

    // Assert
    expect(late).toBeUndefined();
    expect((await current())?.refreshVersion).toBe(3);
  });

  test("should revoke the session as reuse when an old token has no grace entry", async () => {
    // Setup
    const { refresh, tokenAt, current, advanceSeconds } = await build();
    const original = tokenAt(1);
    await refresh(original);
    advanceSeconds(KeyStoreTtls.RefreshTokenGraceInSeconds + 1);

    // Action
    const result = refresh(original);

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(result).rejects.toMatchObject({ name: "TokenReuse" });
    expect(await current()).toBeNull();
  });

  test("should leave the grace entry at the grace period when the losing request's session read fails", async () => {
    // Setup
    const { sessionService, sessionStore, tokenAt, keyStore, graceKey } = await build();
    const token = tokenAt(1);
    const first = await sessionService.verifyRefreshToken(token);
    const second = await sessionService.verifyRefreshToken(token);
    await sessionService.rotateRefreshToken(first.decodedToken, first.session);
    vi.spyOn(sessionStore, "findById").mockRejectedValueOnce(new Error("database unavailable"));

    // Action
    const result = sessionService.rotateRefreshToken(second.decodedToken, second.session);

    // Assert
    await expect(result).rejects.toThrow("database unavailable");
    expect(await keyStore.ttl(graceKey(1))).toBe(KeyStoreTtls.RefreshTokenGraceInSeconds);
  });

  test("should refuse a request that lost the race to a sign-out, and not revive the session from its grace entry", async () => {
    // Setup
    const { sessionService, tokenAt, signOut, current } = await build();
    const verified = await sessionService.verifyRefreshToken(tokenAt(1));
    await signOut();

    // Action
    const lost = sessionService.rotateRefreshToken(verified.decodedToken, verified.session);
    await expect(lost).rejects.toMatchObject({ name: "InvalidToken" });
    const replay = sessionService.verifyRefreshToken(tokenAt(1));

    // Assert
    await expect(replay).rejects.toMatchObject({ name: "InvalidToken" });
    expect(await current()).not.toBeNull();
  });

  test("should refuse grace entries written before a sign-out", async () => {
    // Setup
    const { sessionService, refresh, tokenAt, signOut, keyStore, graceKey, current } = await build();
    const original = tokenAt(1);
    const v2 = (await refresh(original)) as string;
    await refresh(v2);
    await signOut();

    // Action
    const results = await Promise.all(
      [original, v2].map((stale) => sessionService.verifyRefreshToken(stale).catch((err: Error) => err))
    );

    // Assert
    expect(await keyStore.getItem(graceKey(1))).not.toBeNull();
    expect(await keyStore.getItem(graceKey(2))).not.toBeNull();
    expect(results.map((err) => (err as Error).name)).toEqual(["InvalidToken", "InvalidToken"]);
    expect(await current()).not.toBeNull();
  });

  test("should keep a grace entry for concurrent requests when the update waits past the grace period", async () => {
    // Setup
    const { sessionService, sessionStore, tokenAt, advanceSeconds, keyStore, graceKey, current } = await build();
    const original = tokenAt(1);
    let concurrent: Awaited<ReturnType<typeof sessionService.verifyRefreshToken>> | undefined;
    const advance = sessionStore.advanceRefreshVersion.bind(sessionStore);
    vi.spyOn(sessionStore, "advanceRefreshVersion").mockImplementationOnce(async (input) => {
      advanceSeconds(KeyStoreTtls.RefreshTokenGraceInSeconds + 2);
      const updated = await advance(input);
      concurrent = await sessionService.verifyRefreshToken(original);
      return updated;
    });

    // Action
    const verified = await sessionService.verifyRefreshToken(original);
    const rotation = await sessionService.rotateRefreshToken(verified.decodedToken, verified.session);

    // Assert
    expect(rotation.isGraceHit).toBe(false);
    expect(concurrent?.isGraceHit).toBe(true);
    expect((await current())?.refreshVersion).toBe(2);
    expect(await keyStore.ttl(graceKey(1))).toBe(KeyStoreTtls.RefreshTokenGraceInSeconds);
  });

  test("should still return the rotated token when settling the grace entry fails", async () => {
    // Setup
    const { sessionService, keyStore, tokenAt, refresh, graceKey } = await build();
    const original = tokenAt(1);
    const setItem = keyStore.setItemWithExpiry.bind(keyStore);
    vi.spyOn(keyStore, "setItemWithExpiry").mockImplementation(async (...args) => {
      if (Number(args[1]) === KeyStoreTtls.RefreshTokenGraceInSeconds) throw new Error("redis unavailable");
      return setItem(...args);
    });
    const warn = vi.mocked(logger.warn);
    warn.mockClear();

    // Action
    const verified = await sessionService.verifyRefreshToken(original);
    const rotation = await sessionService.rotateRefreshToken(verified.decodedToken, verified.session);

    // Assert
    expect(rotation.isGraceHit).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(await keyStore.ttl(graceKey(1))).toBe(KeyStoreTtls.RefreshTokenGracePendingInSeconds);
    expect(await refresh(original)).toBeUndefined();
  });

  test("should pass on a timed-out update and leave the token current", async () => {
    // Setup
    const { sessionService, sessionStore, tokenAt, refresh, current } = await build();
    const original = tokenAt(1);
    vi.spyOn(sessionStore, "advanceRefreshVersion").mockRejectedValueOnce(
      new DependencyTimeoutError({ message: "Refreshing your session took too long. Try again." })
    );

    // Action
    const verified = await sessionService.verifyRefreshToken(original);
    const result = sessionService.rotateRefreshToken(verified.decodedToken, verified.session);

    // Assert
    await expect(result).rejects.toBeInstanceOf(DependencyTimeoutError);
    expect((await current())?.refreshVersion).toBe(1);
    expect(await refresh(original)).toBeDefined();
  });

  test("should refuse a missing token, a token that isn't a refresh token, and an OAuth client's token", async () => {
    // Setup
    const { sessionService, user, session } = await build();
    const accessJwt = crypto
      .jwt()
      .sign(
        { authTokenType: AuthTokenType.ACCESS_TOKEN, userId: user.id, tokenVersionId: session.id },
        TEST_AUTH_SECRET
      );
    const oauthJwt = crypto.jwt().sign(
      {
        authTokenType: AuthTokenType.REFRESH_TOKEN,
        userId: user.id,
        tokenVersionId: session.id,
        refreshVersion: 1,
        oauthClientId: "client"
      },
      TEST_AUTH_SECRET
    );

    // Action
    const missing = sessionService.verifyRefreshToken(undefined);
    const notRefresh = sessionService.verifyRefreshToken(accessJwt);
    const oauth = sessionService.verifyRefreshToken(oauthJwt);
    const oauthAllowed = await sessionService.verifyRefreshToken(oauthJwt, { allowOauthClientToken: true });

    // Assert
    await expect(missing).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(missing).rejects.toMatchObject({ name: "AuthTokenNotFound" });
    await expect(notRefresh).rejects.toThrow("The token provided is not a refresh token");
    await expect(oauth).rejects.toThrow("This refresh token can only be used at the OAuth token endpoint");
    expect(oauthAllowed.isGraceHit).toBe(false);
  });
});

describe("SessionService.refreshAccessToken", () => {
  test("should sign an access token capped by the org's lifetime and a rotated refresh token", async () => {
    // Setup
    const { sessionService, user, rootOrg, orgMember, organizationsService } = arrange();
    const org = rootOrg();
    await orgMember(org.id);
    organizationsService.userTokenExpirations.set(org.id, "1h");
    const session = await sessionService.createSession({ userId: user.id, ip: "127.0.0.1", userAgent: "ua" });
    const refreshToken = crypto.jwt().sign(
      {
        authTokenType: AuthTokenType.REFRESH_TOKEN,
        authMethod: AuthMethod.EMAIL,
        userId: user.id,
        tokenVersionId: session.id,
        refreshVersion: 1,
        organizationId: org.id
      },
      TEST_AUTH_SECRET
    );
    const verified = await sessionService.verifyRefreshToken(refreshToken);
    const { user: account } = await sessionService.assertRefreshTokenAccess(verified.decodedToken);

    // Action
    const refreshed = await sessionService.refreshAccessToken({ ...verified, user: account });

    // Assert
    const access = crypto.jwt().verify(refreshed.token, TEST_AUTH_SECRET) as { exp: number; iat: number };
    const rotated = crypto.jwt().verify(refreshed.refreshToken as string, TEST_AUTH_SECRET) as {
      exp: number;
      iat: number;
      refreshVersion: number;
    };
    expect(access.exp - access.iat).toBe(3600);
    expect(rotated.exp - rotated.iat).toBe(3600);
    expect(rotated.refreshVersion).toBe(2);
    expect(refreshed.organizationId).toBe(org.id);
  });

  test("should refuse a session the org's sign-in policy no longer accepts", async () => {
    // Setup
    const { sessionService, user, organizationStore, orgMember } = arrange();
    const org = actorOrg({ ssoPolicy: { authEnforced: true } });
    organizationStore.add(org);
    await orgMember(org.id);
    const session = await sessionService.createSession({ userId: user.id, ip: "127.0.0.1", userAgent: "ua" });
    const decodedToken = refreshClaims({ userId: user.id, tokenVersionId: session.id, organizationId: org.id });

    // Action
    const result = sessionService.refreshAccessToken({
      decodedToken,
      session,
      isGraceHit: true,
      user: user as never
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("SessionService.assertSessionFresh", () => {
  test("should read the session from the store the caller names and refuse a signed-out session", async () => {
    // Setup
    const { sessionService, sessionStore, accessToken, user } = arrange();
    const token = await accessToken();
    const findById = vi.spyOn(sessionStore, "findById");
    const fresh = { userId: user.id, tokenVersionId: token.tokenVersionId, accessVersion: token.accessVersion };

    // Action
    const result = await sessionService.assertSessionFresh({ ...fresh, readFrom: ReadFrom.Primary });
    await sessionStore.bumpVersions({ id: token.tokenVersionId, userId: user.id });
    const afterSignOut = sessionService.assertSessionFresh(fresh);

    // Assert
    expect(result.user.id).toBe(user.id);
    expect(findById).toHaveBeenCalledWith(expect.anything(), { readFrom: ReadFrom.Primary });
    await expect(afterSignOut).rejects.toThrow("Your session is no longer valid, please re-authenticate");
  });
});

describe("SessionService.refreshAccessToken without an org", () => {
  test("should sign an access token with the configured lifetime and skip the org checks", async () => {
    // Setup
    const { sessionService, user } = arrange();
    const session = await sessionService.createSession({ userId: user.id, ip: "127.0.0.1", userAgent: "ua" });
    const decodedToken = refreshClaims({ userId: user.id, tokenVersionId: session.id });

    // Action
    const refreshed = await sessionService.refreshAccessToken({
      decodedToken,
      session,
      isGraceHit: false,
      user: user as never
    });

    // Assert
    const access = crypto.jwt().verify(refreshed.token, TEST_AUTH_SECRET) as { exp: number; iat: number };
    expect(access.exp - access.iat).toBe(24 * 3600);
    expect(refreshed.organizationId).toBeUndefined();
    expect(refreshed.refreshToken).toBeDefined();
  });
});

describe("SessionService sessions", () => {
  test("should sign a session out on logout, so its access tokens stop working", async () => {
    // Setup
    const { sessionService, accessToken, user } = arrange();
    const token = await accessToken();
    const refreshToken = crypto.jwt().sign(
      {
        authTokenType: AuthTokenType.REFRESH_TOKEN,
        userId: user.id,
        tokenVersionId: token.tokenVersionId,
        refreshVersion: 1
      },
      TEST_AUTH_SECRET
    );

    // Action
    await sessionService.logout(refreshToken);
    const result = sessionService.authenticateAccessToken(token);

    // Assert
    await expect(result).rejects.toThrow("Your session is no longer valid, please re-authenticate");
  });

  test("should reuse a device's session, list the user's sessions and revoke them", async () => {
    // Setup
    const { sessionService, user } = arrange();
    const device = { userId: user.id, ip: "127.0.0.1", userAgent: "browser" };
    const first = await sessionService.findOrCreateSession(device);
    const again = await sessionService.findOrCreateSession(device);
    const cli = await sessionService.createSession({ ...device, userAgent: "cli" });
    const page = { offset: 0, limit: 20 };

    // Action
    const listed = await sessionService.listSessions(user.id, page);
    await sessionService.revokeSession({ userId: user.id, id: cli.id });
    const afterOne = await sessionService.listSessions(user.id, page);
    await sessionService.revokeAllSessions(user.id);

    // Assert
    expect(again.id).toBe(first.id);
    expect(listed.sessions).toHaveLength(2);
    expect(listed.totalCount).toBe(2);
    expect(afterOne.sessions.map((session) => session.id)).toEqual([first.id]);
    expect(await sessionService.listSessions(user.id, page)).toEqual({ sessions: [], totalCount: 0 });
  });
});

describe("SessionService.authenticateAccessToken last used", () => {
  test("should return when the session was last used, as the check read it", async () => {
    // Setup
    const { sessionService, sessionStore, accessToken } = arrange();
    const token = await accessToken();
    const lastUsed = new Date("2026-11-30T09:00:00Z");
    sessionStore.touch(token.tokenVersionId, lastUsed);

    // Action
    const result = await sessionService.authenticateAccessToken(token);

    // Assert
    expect(result.sessionLastUsed).toEqual(lastUsed);
  });
});

describe("SessionService.markSessionUsed", () => {
  const arrangeSession = async (lastUsed: Date) => {
    const context = arrange();
    const session = await context.sessionService.createSession({
      userId: context.user.id,
      ip: "203.0.113.1",
      userAgent: "Infisical OAuth - registered-client"
    });
    context.sessionStore.touch(session.id, lastUsed);
    return { ...context, session };
  };

  // The point is the query it saves: every MCP tool call reaches this.
  test("should not query for a session used in the last 5 minutes", async () => {
    // Setup
    const lastUsed = new Date(Date.now() - 60 * 1000);
    const { sessionService, sessionStore, user, session } = await arrangeSession(lastUsed);
    const markUsed = vi.spyOn(sessionStore, "markUsed");

    // Action
    await sessionService.markSessionUsed(session.id, lastUsed);

    // Assert
    expect(markUsed).not.toHaveBeenCalled();
    expect((await sessionService.findSession({ id: session.id, userId: user.id }))?.lastUsed).toEqual(lastUsed);
  });

  test("should write a session last used more than 5 minutes ago", async () => {
    // Setup
    const lastUsed = new Date(Date.now() - 10 * 60 * 1000);
    const { sessionService, user, session } = await arrangeSession(lastUsed);

    // Action
    await sessionService.markSessionUsed(session.id, lastUsed);

    // Assert
    const found = await sessionService.findSession({ id: session.id, userId: user.id });
    expect(found?.lastUsed.getTime()).toBeGreaterThan(Date.now() - 5 * 60 * 1000);
  });
});

describe("SessionService.pageSessionsByDevice", () => {
  const device = (userId: string) => ({ userId, ip: "203.0.113.1", userAgent: "Infisical OAuth - registered-client" });

  test("should page the device's sessions by id", async () => {
    // Setup
    const { sessionService, user } = arrange();
    const sessions = await Promise.all([1, 2, 3].map(() => sessionService.createSession(device(user.id))));
    await sessionService.createSession({ ...device(user.id), userAgent: "browser" });
    const ids = sessions.map(({ id }) => id).sort();

    // Action
    const first = await sessionService.pageSessionsByDevice(device(user.id), { limit: 2 });
    const second = await sessionService.pageSessionsByDevice(device(user.id), { afterId: first[1].id, limit: 2 });

    // Assert
    expect([...first, ...second].map(({ id }) => id)).toEqual(ids);
  });
});

describe("SessionService.within", () => {
  test("should create a session on the caller's transaction, which a rollback undoes", async () => {
    // Setup
    const { sessionService, sessionStore, user } = arrange();
    const caller = new InMemoryTransactionRunner(sessionStore, (locks) => ({ locks }));

    // Action
    const result = caller.run(async ({ tx }) => {
      await sessionService.within(tx).createSession({ userId: user.id, ip: "127.0.0.1", userAgent: "mcp" });
      throw new Error("the caller's next write failed");
    });

    // Assert
    await expect(result).rejects.toThrow("the caller's next write failed");
    expect((await sessionService.listSessions(user.id, { offset: 0, limit: 20 })).sessions).toEqual([]);
  });
});

describe("SessionService.revokeSession", () => {
  test("should report whether a session was deleted", async () => {
    // Setup
    const { sessionService, user } = arrange();
    const session = await sessionService.createSession({ userId: user.id, ip: "127.0.0.1", userAgent: "browser" });

    // Action
    const first = await sessionService.revokeSession({ id: session.id, userId: user.id });
    const again = await sessionService.revokeSession({ id: session.id, userId: user.id });

    // Assert
    expect(first).toBe(true);
    expect(again).toBe(false);
  });
});

describe("SessionService.issueDelegatedTokens", () => {
  const claims = {
    oauthClientId: "oauth_client_1",
    authMethod: AuthMethod.EMAIL,
    userId: "user-id",
    tokenVersionId: "session-id",
    organizationId: "org-id",
    issuingRootOrgId: "org-id",
    isMfaVerified: true,
    mfaMethod: MfaMethod.TOTP
  };

  test("should sign scoped access and refresh tokens checked against the session's own versions", async () => {
    // Setup
    const { sessionService } = arrange();

    // Action
    const { accessToken, refreshToken } = sessionService.issueDelegatedTokens({
      claims: { ...claims, scopes: ["secrets:read"], resource: "https://app.example.com/mcp" },
      access: { version: 3, expiresIn: 600 },
      refresh: { version: 7, expiresIn: "1d" }
    });

    // Assert
    const access = crypto.jwt().verify(accessToken, TEST_AUTH_SECRET) as Record<string, unknown>;
    const refresh = crypto.jwt().verify(refreshToken as string, TEST_AUTH_SECRET) as Record<string, unknown>;
    expect(access).toMatchObject({
      ...claims,
      authTokenType: AuthTokenType.ACCESS_TOKEN,
      accessVersion: 3,
      scopes: ["secrets:read"],
      aud: "https://app.example.com/mcp"
    });
    expect(access).not.toHaveProperty("refreshVersion");
    expect(access).not.toHaveProperty("delegation");
    expect(Number(access.exp) - Number(access.iat)).toBe(600);
    expect(refresh).toMatchObject({ authTokenType: AuthTokenType.REFRESH_TOKEN, refreshVersion: 7 });
    expect(refresh).not.toHaveProperty("accessVersion");
    expect(Number(refresh.exp) - Number(refresh.iat)).toBe(86400);
  });

  test("should sign an access token carrying the user's own permissions, with no audience and no refresh token", async () => {
    // Setup
    const { sessionService } = arrange();

    // Action
    const { accessToken, refreshToken } = sessionService.issueDelegatedTokens({
      claims: { ...claims, delegation: OauthDelegationMode.Full },
      access: { version: 1, expiresIn: 60 }
    });

    // Assert
    const access = crypto.jwt().verify(accessToken, TEST_AUTH_SECRET) as Record<string, unknown>;
    expect(access.delegation).toBe(OauthDelegationMode.Full);
    expect(access).not.toHaveProperty("scopes");
    expect(access).not.toHaveProperty("aud");
    expect(refreshToken).toBeUndefined();
  });

  test("should sign an empty scope list rather than leaving the claim out", async () => {
    // Setup
    const { sessionService } = arrange();

    // Action
    const { accessToken } = sessionService.issueDelegatedTokens({
      claims: { ...claims, scopes: [] },
      access: { version: 1, expiresIn: 60 }
    });

    // Assert
    expect((crypto.jwt().verify(accessToken, TEST_AUTH_SECRET) as Record<string, unknown>).scopes).toEqual([]);
  });
});

describe("SessionService.issueSessionTokens", () => {
  test("should cap the access token by the org's session length and give the refresh token that length", async () => {
    // Setup
    const { sessionService, organizationsService, user } = arrange();
    organizationsService.userTokenExpirations.set("org-id", "2h");
    const session = await sessionService.createSession({ userId: user.id, ip: "127.0.0.1", userAgent: "ua" });

    // Action
    const tokens = await sessionService.issueSessionTokens({
      session,
      claims: {
        authMethod: AuthMethod.EMAIL,
        userId: user.id,
        tokenVersionId: session.id,
        organizationId: "org-id",
        subOrganizationId: "sub-org-id"
      }
    });

    // Assert
    const access = crypto.jwt().verify(tokens.access, TEST_AUTH_SECRET) as Record<string, unknown>;
    const refresh = crypto.jwt().verify(tokens.refresh, TEST_AUTH_SECRET) as Record<string, unknown>;
    expect(access).toMatchObject({
      authTokenType: AuthTokenType.ACCESS_TOKEN,
      accessVersion: session.accessVersion,
      organizationId: "org-id",
      subOrganizationId: "sub-org-id"
    });
    expect(Number(access.exp) - Number(access.iat)).toBe(7200);
    expect(refresh).toMatchObject({
      authTokenType: AuthTokenType.REFRESH_TOKEN,
      refreshVersion: session.refreshVersion
    });
    expect(Number(refresh.exp) - Number(refresh.iat)).toBe(7200);
    expect(tokens.tokenVersionId).toBe(session.id);
  });

  test("should use the instance lifetimes when the tokens name no org", async () => {
    // Setup
    const { sessionService, user } = arrange();
    const session = await sessionService.createSession({ userId: user.id, ip: "127.0.0.1", userAgent: "ua" });

    // Action
    const tokens = await sessionService.issueSessionTokens({
      session,
      claims: { authMethod: AuthMethod.EMAIL, userId: user.id, tokenVersionId: session.id }
    });

    // Assert
    const access = crypto.jwt().verify(tokens.access, TEST_AUTH_SECRET) as Record<string, unknown>;
    const refresh = crypto.jwt().verify(tokens.refresh, TEST_AUTH_SECRET) as Record<string, unknown>;
    expect(Number(access.exp) - Number(access.iat)).toBe(86400);
    expect(Number(refresh.exp) - Number(refresh.iat)).toBe(90 * 86400);
    expect(access).not.toHaveProperty("subOrganizationId");
  });
});
