import { TUsers } from "@app/db/schemas";
import { Actor, TActorContextBase, TActorOrg } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TActorContextService, TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { AuthMethod, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { OauthDelegationMode } from "@app/lib/auth/oauth";
import { userPrincipal } from "@app/lib/auth/principal";
import { crypto } from "@app/lib/crypto/cryptography";
import { getMinExpiresIn } from "@app/lib/fn";
import { logger } from "@app/lib/logger";

import { Session } from "../../models/session";
import {
  TRefreshGraceCache,
  TSessionDevice,
  TSessionKey,
  TSessionStore,
  TSessionStores,
  TUserStore
} from "../dependencies";
import type { AuthModeJwtTokenPayload, AuthModeRefreshJwtTokenPayload } from "../helpers/token-payloads";

export type TSessionConfig = {
  // AUTH_SECRET: signs and verifies session tokens.
  authSecret: string;
  // JWT_AUTH_LIFETIME, capped by the org's own session lifetime.
  accessTokenLifetime: string;
  // JWT_REFRESH_LIFETIME, for a refresh token not scoped to an org.
  refreshTokenLifetime: string;
};

// The org a session token is scoped to. Empty strings and a null org when it isn't scoped to one.
export type TSessionOrgScope = {
  orgId: string;
  orgName: string;
  rootOrgId: string;
  parentOrgId: string;
  org: TActorOrg | null;
};

export type TAuthenticatedSession = TSessionOrgScope & {
  user: TUsers;
  tokenVersionId: string;
  // When the session was last used, as the check read it, so marking it used costs no query while it is fresh.
  sessionLastUsed: Date;
};

export type TVerifiedRefreshToken = {
  decodedToken: AuthModeRefreshJwtTokenPayload;
  session: Session;
  // An old token presented within the grace window: accepted, but not rotated again.
  isGraceHit: boolean;
};

export type TRefreshRotation =
  | { isGraceHit: true }
  | { isGraceHit: false; newRefreshToken: string; updatedSession: { id: string; refreshVersion: number } };

export type TRefreshedAccessToken = {
  token: string;
  // Set only when the refresh token was rotated, not on a grace hit.
  refreshToken?: string;
  organizationId?: string;
  subOrganizationId?: string;
};

// The claims of a token an OAuth application holds for a user. Exactly one delegation marker: `scopes` narrows the
// user's permissions to what they consented to, `delegation` carries them unnarrowed. Neither claim means zero
// permissions, so dropping one by mistake fails closed. See OauthDelegationMode.
export type TDelegatedTokenClaims = {
  // Marks the token as delegated: extractAuth maps tokens carrying it to AuthMode.OAUTH, so the default first-party
  // JWT middleware refuses them.
  oauthClientId: string;
  authMethod: AuthMethod;
  userId: string;
  tokenVersionId: string;
  organizationId: string;
  issuingRootOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  // The server the token is for (RFC 8707), signed as `aud`.
  resource?: string;
  // Set when that server is a product's resource (OauthProductResource), signed as `oauthResourceKind`. The Infisical
  // API refuses a token that carries it.
  resourceKind?: string;
} & ({ scopes: string[]; delegation?: never } | { delegation: OauthDelegationMode.Full; scopes?: never });

// A token is checked against its session's version for its type (accessVersion or refreshVersion).
export type TDelegatedTokenSigning = { version: number; expiresIn: string | number };

// The claims every first-party session token carries.
export type TSessionTokenClaims = {
  authMethod: AuthMethod;
  userId: string;
  tokenVersionId: string;
  organizationId?: string;
  subOrganizationId?: string;
  issuingRootOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  idpMfaOrgId?: string;
};

export type TUserTokens = { access: string; refresh: string; tokenVersionId: string };

// Session writes on the caller's transaction, for the OAuth Server. It records an MCP connection with the session it
// creates: finding sessions to reuse skips MCP connections by that record, so the two must commit together. It revokes
// a client's sessions with the change to the client that ends them.
export type TSessionTransaction = {
  createSession(device: TSessionDevice): Promise<Session>;
  revokeSessionsByUserAgent(userAgent: string): Promise<void>;
};

export type TSessionService = {
  // The per-request check of a user access token: the session, the user and the org it is scoped to. `readFrom` is
  // for a caller that retries on the primary a session created a moment ago.
  authenticateAccessToken(
    token: AuthModeJwtTokenPayload,
    options?: { readFrom?: ReadFrom }
  ): Promise<TAuthenticatedSession>;
  // The session and user half of that check, for a token checked outside the request hook.
  assertSessionFresh(input: {
    userId: string;
    tokenVersionId: string;
    accessVersion: number;
    readFrom?: ReadFrom;
  }): Promise<{ user: TUsers }>;
  verifyRefreshToken(
    refreshToken: string | undefined,
    options?: { allowOauthClientToken?: boolean }
  ): Promise<TVerifiedRefreshToken>;
  // The user can still use the token: accepted, not locked, still in the org it names.
  assertRefreshTokenAccess(decodedToken: AuthModeRefreshJwtTokenPayload): Promise<{ user: TUsers }>;
  rotateRefreshToken(decodedToken: AuthModeRefreshJwtTokenPayload, session: Session): Promise<TRefreshRotation>;
  // A new access token for a verified refresh token, rotating it unless it was a grace hit.
  refreshAccessToken(input: TVerifiedRefreshToken & { user: TUsers }): Promise<TRefreshedAccessToken>;
  findOrCreateSession(device: TSessionDevice): Promise<Session>;
  // The device's sessions by id, after `afterId` when given, for a caller that decides which one to reuse. Reads the
  // replica.
  pageSessionsByDevice(device: TSessionDevice, page: { afterId?: string; limit: number }): Promise<Session[]>;
  createSession(device: TSessionDevice): Promise<Session>;
  findSession(key: TSessionKey, options?: TReadOptions): Promise<Session | null>;
  // For a caller that holds a session's id but not its user.
  findSessionById(sessionId: string, options?: TReadOptions): Promise<Session | null>;
  listSessions(
    userId: string,
    page: { offset: number; limit: number }
  ): Promise<{ sessions: Session[]; totalCount: number }>;
  // Signs out the session the refresh token belongs to: its tokens stop working and the row stays.
  logout(refreshToken: string | undefined): Promise<void>;
  // Whether a session was deleted.
  revokeSession(key: TSessionKey): Promise<boolean>;
  revokeAllSessions(userId: string): Promise<void>;
  revokeSessionsByUserAgent(userAgent: string): Promise<void>;
  // Moves lastUsed to now when it is more than SESSION_LAST_USED_RESOLUTION_MS old. `lastUsed` is what the caller
  // already read (authenticateAccessToken's `sessionLastUsed`), so a fresh session costs no query.
  markSessionUsed(sessionId: string, lastUsed: Date): Promise<void>;
  // Signs the tokens of an OAuth application's grant on a session the caller already found or created. The caller
  // decides the lifetimes; a refresh token is signed only when `refresh` is given.
  issueDelegatedTokens(input: {
    claims: TDelegatedTokenClaims;
    access: TDelegatedTokenSigning;
    refresh?: TDelegatedTokenSigning;
  }): { accessToken: string; refreshToken?: string };
  // Signs a sign-in's access and refresh tokens on a session the caller already found or created. The claims'
  // organizationId sets the lifetimes: the org's session length caps the access token and is the refresh token's.
  issueSessionTokens(input: { session: Session; claims: TSessionTokenClaims }): Promise<TUserTokens>;
  within(tx: TTransaction): TSessionTransaction;
};

const INVALID_TOKEN = "InvalidToken";

const sessionNoLongerValid = () =>
  new AuthenticationRefusedError({
    name: INVALID_TOKEN,
    message: "Your session is no longer valid, please re-authenticate"
  });

const accountLocked = () => new AuthenticationRefusedError({ message: "Account is locked" });

// A session's lastUsed otherwise moves only when its refresh token rotates, which an MCP client does about once an
// access token lifetime.
const SESSION_LAST_USED_RESOLUTION_MS = 5 * 60 * 1000;

export class SessionService implements TSessionService {
  constructor(
    private readonly sessionStore: TSessionStore,
    private readonly transactionRunner: TTransactionRunner<TSessionStores>,
    private readonly userStore: TUserStore,
    private readonly refreshGraceCache: TRefreshGraceCache,
    private readonly membershipService: TMembershipService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly organizationsService: TOrganizationsService,
    private readonly config: TSessionConfig
  ) {}

  async authenticateAccessToken(
    token: AuthModeJwtTokenPayload,
    { readFrom }: { readFrom?: ReadFrom } = {}
  ): Promise<TAuthenticatedSession> {
    const { user, session } = await this.findFreshSession({
      userId: token.userId,
      tokenVersionId: token.tokenVersionId,
      accessVersion: token.accessVersion,
      readFrom
    });
    const scope = await this.resolveOrgScope({
      userId: user.id,
      organizationId: token.organizationId,
      subOrganizationId: token.subOrganizationId
    });
    return { user, tokenVersionId: token.tokenVersionId, sessionLastUsed: session.lastUsed, ...scope };
  }

  async assertSessionFresh({
    userId,
    tokenVersionId,
    accessVersion,
    readFrom
  }: {
    userId: string;
    tokenVersionId: string;
    accessVersion: number;
    readFrom?: ReadFrom;
  }): Promise<{ user: TUsers }> {
    const { user } = await this.findFreshSession({ userId, tokenVersionId, accessVersion, readFrom });
    return { user };
  }

  async verifyRefreshToken(
    refreshToken: string | undefined,
    options?: { allowOauthClientToken?: boolean }
  ): Promise<TVerifiedRefreshToken> {
    if (!refreshToken) throw new EntityNotFoundError({ name: "AuthTokenNotFound", message: "Invalid token" });

    const decodedToken = crypto.jwt().verify(refreshToken, this.config.authSecret) as AuthModeRefreshJwtTokenPayload;
    if (decodedToken.authTokenType !== AuthTokenType.REFRESH_TOKEN) {
      throw new AuthenticationRefusedError({
        message: "The token provided is not a refresh token",
        name: INVALID_TOKEN
      });
    }
    if (decodedToken.oauthClientId && !options?.allowOauthClientToken) {
      throw new AuthenticationRefusedError({
        message: "This refresh token can only be used at the OAuth token endpoint",
        name: INVALID_TOKEN
      });
    }

    const session = await this.sessionStore.findById(
      { id: decodedToken.tokenVersionId, userId: decodedToken.userId },
      { readFrom: ReadFrom.Primary }
    );
    if (!session) throw new AuthenticationRefusedError({ message: "Invalid token", name: INVALID_TOKEN });

    if (!session.isCurrentRefreshVersion(decodedToken.refreshVersion)) {
      // Every version rotated away within the grace window keeps its own entry, so several tabs (or a slow request
      // more than one rotation behind) still present an accepted token.
      const graceAccessVersion = await this.refreshGraceCache.findAccessVersion({
        sessionId: session.id,
        refreshVersion: decodedToken.refreshVersion
      });
      if (graceAccessVersion !== null) {
        if (graceAccessVersion !== session.accessVersion) throw sessionNoLongerValid();
        return { decodedToken, session, isGraceHit: true };
      }

      // An old token used outside the grace window is treated as stolen.
      await this.sessionStore.delete({ id: session.id, userId: decodedToken.userId });
      throw new AuthenticationRefusedError({
        message: "Refresh token reuse detected. Session has been revoked for security.",
        name: "TokenReuse"
      });
    }

    return { decodedToken, session, isGraceHit: false };
  }

  async assertRefreshTokenAccess(decodedToken: AuthModeRefreshJwtTokenPayload): Promise<{ user: TUsers }> {
    const user = await this.userStore.findById(decodedToken.userId);
    if (!user || !user.isAccepted)
      throw new AuthenticationRefusedError({ message: "Invalid token", name: INVALID_TOKEN });
    if (user.isLocked()) throw accountLocked();

    await this.resolveOrgScope({
      userId: user.id,
      organizationId: decodedToken.organizationId,
      subOrganizationId: decodedToken.subOrganizationId
    });
    return { user: user.toJSON() };
  }

  async rotateRefreshToken(decodedToken: AuthModeRefreshJwtTokenPayload, session: Session): Promise<TRefreshRotation> {
    const grace = {
      sessionId: session.id,
      refreshVersion: session.refreshVersion,
      accessVersion: session.accessVersion
    };
    // A failure is only logged: the pending entry still covers the window, for longer, and failing the request after
    // the version moved would leave the client holding only its old token.
    const settleGraceEntry = async () => {
      try {
        await this.refreshGraceCache.settle(grace);
      } catch (error) {
        logger.warn(error, `Failed to shorten the refresh token grace entry [sessionId=${session.id}]`);
      }
    };

    // Written before the version moves, with a TTL that outlives the move: a concurrent request holding the old token
    // that reads the new version must find the entry, or it would revoke the session as reuse.
    await this.refreshGraceCache.holdPending(grace);

    const updatedSession = await this.sessionStore.advanceRefreshVersion({
      id: session.id,
      userId: decodedToken.userId,
      expectedRefreshVersion: session.refreshVersion
    });
    if (!updatedSession) {
      // This request's pending write may have landed after the winner settled the entry, so it is settled again before
      // anything here can throw. Harmless if the session was signed out: the accessVersion check still refuses it.
      await settleGraceEntry();
      // Either a concurrent request with the same token rotated it first (a grace hit), or the session was revoked or
      // signed out meanwhile, which also bumps accessVersion.
      const current = await this.sessionStore.findById(
        { id: session.id, userId: decodedToken.userId },
        { readFrom: ReadFrom.Primary }
      );
      if (!current || current.accessVersion !== session.accessVersion) throw sessionNoLongerValid();
      return { isGraceHit: true };
    }

    await settleGraceEntry();

    const refreshTokenExpiresIn = decodedToken.organizationId
      ? await this.organizationsService.getUserTokenExpiration(decodedToken.organizationId)
      : this.config.refreshTokenLifetime;

    const newRefreshToken = this.signSessionToken(
      SessionService.claimsOf(decodedToken, updatedSession.id),
      AuthTokenType.REFRESH_TOKEN,
      { version: updatedSession.refreshVersion, expiresIn: refreshTokenExpiresIn }
    );

    return { isGraceHit: false, newRefreshToken, updatedSession };
  }

  async refreshAccessToken({
    decodedToken,
    session,
    isGraceHit,
    user
  }: TVerifiedRefreshToken & { user: TUsers }): Promise<TRefreshedAccessToken> {
    let newRefreshToken: string | undefined;
    if (!isGraceHit) {
      const rotation = await this.rotateRefreshToken(decodedToken, session);
      if (!rotation.isGraceHit) newRefreshToken = rotation.newRefreshToken;
    }

    let expiresIn: string | number = this.config.accessTokenLifetime;
    if (decodedToken.organizationId) {
      const orgId = decodedToken.subOrganizationId || decodedToken.organizationId;
      // Refuses a session the org's sign-in policy no longer accepts (SSO enforced since it began).
      await this.actorContextService.forSession({ principal: userPrincipal(user, decodedToken.authMethod), orgId });
      expiresIn = getMinExpiresIn(
        this.config.accessTokenLifetime,
        await this.organizationsService.getUserTokenExpiration(orgId)
      );
    }

    const token = this.signSessionToken(SessionService.claimsOf(decodedToken, session.id), AuthTokenType.ACCESS_TOKEN, {
      version: session.accessVersion,
      expiresIn
    });

    return {
      token,
      refreshToken: newRefreshToken,
      organizationId: decodedToken.organizationId,
      subOrganizationId: decodedToken.subOrganizationId
    };
  }

  async findOrCreateSession(device: TSessionDevice): Promise<Session> {
    return (await this.sessionStore.findByDevice(device)) ?? this.sessionStore.insert(device);
  }

  pageSessionsByDevice(device: TSessionDevice, page: { afterId?: string; limit: number }): Promise<Session[]> {
    return this.sessionStore.pageByDevice(device, page);
  }

  createSession(device: TSessionDevice): Promise<Session> {
    return this.sessionStore.insert(device);
  }

  findSession(key: TSessionKey, options?: TReadOptions): Promise<Session | null> {
    return this.sessionStore.findById(key, options);
  }

  findSessionById(sessionId: string, options?: TReadOptions): Promise<Session | null> {
    return this.sessionStore.findByIdForAnyUser(sessionId, options);
  }

  listSessions(
    userId: string,
    page: { offset: number; limit: number }
  ): Promise<{ sessions: Session[]; totalCount: number }> {
    return this.sessionStore.pageByUser(userId, page);
  }

  async logout(refreshToken: string | undefined): Promise<void> {
    const { decodedToken } = await this.verifyRefreshToken(refreshToken);
    await this.sessionStore.bumpVersions({ id: decodedToken.tokenVersionId, userId: decodedToken.userId });
  }

  async revokeSession(key: TSessionKey): Promise<boolean> {
    return (await this.sessionStore.delete(key)).length > 0;
  }

  async revokeAllSessions(userId: string): Promise<void> {
    await this.sessionStore.delete({ userId });
  }

  async revokeSessionsByUserAgent(userAgent: string): Promise<void> {
    await this.sessionStore.deleteByUserAgent(userAgent);
  }

  async markSessionUsed(sessionId: string, lastUsed: Date): Promise<void> {
    const staleBefore = new Date(Date.now() - SESSION_LAST_USED_RESOLUTION_MS);
    if (lastUsed >= staleBefore) return;
    await this.sessionStore.markUsed(sessionId, staleBefore);
  }

  within(tx: TTransaction): TSessionTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      createSession: (device) => runner.run(({ stores }) => stores.sessionStore.insert(device)),
      revokeSessionsByUserAgent: async (userAgent) => {
        await runner.run(({ stores }) => stores.sessionStore.deleteByUserAgent(userAgent));
      }
    };
  }

  issueDelegatedTokens({
    claims,
    access,
    refresh
  }: {
    claims: TDelegatedTokenClaims;
    access: TDelegatedTokenSigning;
    refresh?: TDelegatedTokenSigning;
  }): { accessToken: string; refreshToken?: string } {
    return {
      accessToken: this.signDelegatedToken(claims, AuthTokenType.ACCESS_TOKEN, access),
      refreshToken: refresh ? this.signDelegatedToken(claims, AuthTokenType.REFRESH_TOKEN, refresh) : undefined
    };
  }

  async issueSessionTokens({
    session,
    claims
  }: {
    session: Session;
    claims: TSessionTokenClaims;
  }): Promise<TUserTokens> {
    let accessTokenLifetime: string | number = this.config.accessTokenLifetime;
    let refreshTokenLifetime: string | number = this.config.refreshTokenLifetime;
    if (claims.organizationId) {
      const orgLifetime = await this.organizationsService.getUserTokenExpiration(claims.organizationId);
      accessTokenLifetime = getMinExpiresIn(this.config.accessTokenLifetime, orgLifetime);
      refreshTokenLifetime = orgLifetime;
    }
    return {
      access: this.signSessionToken(claims, AuthTokenType.ACCESS_TOKEN, {
        version: session.accessVersion,
        expiresIn: accessTokenLifetime
      }),
      refresh: this.signSessionToken(claims, AuthTokenType.REFRESH_TOKEN, {
        version: session.refreshVersion,
        expiresIn: refreshTokenLifetime
      }),
      tokenVersionId: session.id
    };
  }

  // A refresh token's claims, carried over to the tokens a refresh signs.
  private static claimsOf(decodedToken: AuthModeRefreshJwtTokenPayload, tokenVersionId: string): TSessionTokenClaims {
    return {
      authMethod: decodedToken.authMethod,
      userId: decodedToken.userId,
      tokenVersionId,
      organizationId: decodedToken.organizationId,
      subOrganizationId: decodedToken.subOrganizationId,
      issuingRootOrgId: decodedToken.issuingRootOrgId,
      isMfaVerified: decodedToken.isMfaVerified,
      mfaMethod: decodedToken.mfaMethod,
      idpMfaOrgId: decodedToken.idpMfaOrgId
    };
  }

  private signSessionToken(
    claims: TSessionTokenClaims,
    tokenType: AuthTokenType.ACCESS_TOKEN | AuthTokenType.REFRESH_TOKEN,
    { version, expiresIn }: TDelegatedTokenSigning,
    extraClaims: Record<string, unknown> = {}
  ): string {
    return crypto.jwt().sign(
      {
        authMethod: claims.authMethod,
        authTokenType: tokenType,
        userId: claims.userId,
        tokenVersionId: claims.tokenVersionId,
        ...(tokenType === AuthTokenType.ACCESS_TOKEN ? { accessVersion: version } : { refreshVersion: version }),
        organizationId: claims.organizationId,
        ...(claims.subOrganizationId && { subOrganizationId: claims.subOrganizationId }),
        issuingRootOrgId: claims.issuingRootOrgId,
        isMfaVerified: claims.isMfaVerified,
        mfaMethod: claims.mfaMethod,
        idpMfaOrgId: claims.idpMfaOrgId,
        ...extraClaims
      },
      this.config.authSecret,
      { expiresIn }
    );
  }

  private signDelegatedToken(
    claims: TDelegatedTokenClaims,
    tokenType: AuthTokenType.ACCESS_TOKEN | AuthTokenType.REFRESH_TOKEN,
    signing: TDelegatedTokenSigning
  ): string {
    return this.signSessionToken(
      {
        authMethod: claims.authMethod,
        userId: claims.userId,
        tokenVersionId: claims.tokenVersionId,
        organizationId: claims.organizationId,
        issuingRootOrgId: claims.issuingRootOrgId,
        isMfaVerified: claims.isMfaVerified,
        mfaMethod: claims.mfaMethod
      },
      tokenType,
      signing,
      {
        oauthClientId: claims.oauthClientId,
        ...(claims.delegation ? { delegation: claims.delegation } : { scopes: claims.scopes }),
        ...(claims.resource ? { aud: claims.resource } : {}),
        ...(claims.resourceKind ? { oauthResourceKind: claims.resourceKind } : {})
      }
    );
  }

  private async findFreshSession({
    userId,
    tokenVersionId,
    accessVersion,
    readFrom
  }: {
    userId: string;
    tokenVersionId: string;
    accessVersion: number;
    readFrom?: ReadFrom;
  }): Promise<{ user: TUsers; session: Session }> {
    const session = await this.sessionStore.findById({ id: tokenVersionId, userId }, { readFrom });
    if (!session || !session.acceptsAccessVersion(accessVersion)) throw sessionNoLongerValid();

    const user = await this.userStore.findById(session.userId);
    if (!user || !user.isAccepted) throw sessionNoLongerValid();
    if (user.isLocked()) throw accountLocked();
    return { user: user.toJSON(), session };
  }

  private async assertActiveOrgMembership(userId: string, orgId: string, anyStatus = false): Promise<void> {
    const membership = await this.membershipService.findEffectiveOrgMembership({
      actor: Actor.user(userId),
      orgId,
      anyStatus
    });
    if (!membership) throw new PermissionDeniedError({ message: "User not member of organization" });
    if (!membership.isActive) throw new PermissionDeniedError({ message: "User organization membership is inactive" });
  }

  private async resolveOrgScope({
    userId,
    organizationId,
    subOrganizationId
  }: {
    userId: string;
    organizationId?: string;
    subOrganizationId?: string;
  }): Promise<TSessionOrgScope> {
    if (!organizationId) {
      if (subOrganizationId) throw new AuthenticationRefusedError({ message: "Invalid token" });
      return { orgId: "", orgName: "", rootOrgId: "", parentOrgId: "", org: null };
    }

    if (!subOrganizationId) {
      const organization = await this.actorContextService.findActorOrg(organizationId);
      if (!organization) {
        throw new AuthenticationRefusedError({
          message: `The organization with ID '${organizationId}' no longer exists. Log in again.`
        });
      }
      await this.assertActiveOrgMembership(userId, organizationId);
      return {
        orgId: organizationId,
        orgName: organization.name,
        rootOrgId: organizationId,
        parentOrgId: organizationId,
        org: organization
      };
    }

    const subOrganization = await this.actorContextService.findActorOrg(subOrganizationId);
    if (!subOrganization) {
      throw new AuthenticationRefusedError({
        message: `The sub-organization with ID '${subOrganizationId}' no longer exists. Log in again.`
      });
    }
    if (subOrganization.rootOrgId !== organizationId || subOrganization.id === organizationId) {
      throw new PermissionDeniedError({ message: "Sub-organization does not belong to the token's organization" });
    }

    // selectOrganization also lets a still-invited root member into a sub-org: selecting a sub-org never promotes the
    // root membership, so only deactivation is a reason to refuse here.
    await this.assertActiveOrgMembership(userId, organizationId, true);
    await this.assertActiveOrgMembership(userId, subOrganization.id);

    return {
      orgId: subOrganization.id,
      orgName: subOrganization.name,
      rootOrgId: organizationId,
      parentOrgId: subOrganization.parentOrgId,
      org: subOrganization
    };
  }
}
