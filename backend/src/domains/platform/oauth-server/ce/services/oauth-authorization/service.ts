import { OrganizationActionScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, ActorContextMemo, TActorContext, TActorContextBase } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  ExternalSystemError,
  PermissionDeniedError
} from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TActorContextService,
  TOrganizationSettings,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  MfaPolicy,
  Session,
  TFederatedAccountService,
  TSessionDevice,
  TSessionService,
  TUserService,
  TVerifiedRefreshToken,
  User,
  UserAliasType
} from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { OauthDelegationMode, OauthGrantType } from "@app/lib/auth/oauth";
import { OauthScope } from "@app/lib/auth/oauth-scopes";
import { userPrincipal } from "@app/lib/auth/principal";

import { AuthorizationClient } from "../../models/authorization-client";
import { AuthorizationCode } from "../../models/authorization-code";
import { OauthAuthorization, OauthAuthorizationResource } from "../../models/oauth-authorization";
import { OauthClient } from "../../models/oauth-client";
import { OauthGrantRefusalCode, OauthGrantRefusedError } from "../../models/oauth-grant-refused-error";
import { OauthIssuanceFailedError } from "../../models/oauth-issuance-failed-error";
import { OauthScopeRequest } from "../../models/oauth-scope-request";
import { OauthServerUrls } from "../../models/oauth-server-urls";
import { PublicOauthClient } from "../../models/public-oauth-client";
import { TokenLifetimes } from "../../models/token-lifetimes";
import {
  TAuthorizationCodeCache,
  TClientMetadataDocumentClient,
  TOauthAuthorizationRow,
  TOauthAuthorizationStore,
  TOauthClientStore,
  TOauthServerStores,
  TSubjectTokenVerifier
} from "../dependencies";
import { assertOauthOrg } from "../helpers/oauth-org";

export type TOauthAuthorizationServiceConfig = {
  siteUrl?: string;
  mcpServerUrl?: string;
  // JWT_AUTH_LIFETIME and JWT_REFRESH_LIFETIME, which cap what any application issues.
  accessTokenLifetime: string;
  refreshTokenLifetime: string;
};

export type TAuthorizationRequest = {
  clientId: string;
  redirectUri: string;
  scope?: string;
  resource?: string;
};

export type TAuthorizeInfo = {
  clientName: string;
  clientDescription: string | null;
  // Where a public client's details came from, since nobody in the org vetted them. Null for a registered client.
  publicClientHost: string | null;
  requirePkce: boolean;
  requestedScopes: { scope: OauthScope; description: string }[];
};

// The signed-in session consenting, as its access token describes it.
export type TConsentInput = TAuthorizationRequest & {
  state?: string;
  codeChallenge?: string;
  codeChallengeMethod?: "S256";
  // The session's org, which a public client is granted since it belongs to no org of its own.
  orgId: string;
  userId: string;
  authMethod: AuthMethod;
  issuingRootOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  idpMfaOrgId?: string;
  ip: string;
};

export type TConsent = {
  callbackUrl: string;
  clientName: string;
  // The org the client was granted.
  orgId: string;
  scopes: OauthScope[];
  resource?: string;
};

// Missing ones are refused as RFC 6749 `invalid_client`; a public client sends only its ID.
export type TClientCredentials = { clientId?: string; clientSecret?: string };

export type TIssuedTokens = {
  accessToken: string;
  // Absent when the client is not registered for the refresh grant, or on a refresh the session answered from its
  // grace window: the client keeps the refresh token it holds.
  refreshToken?: string;
  expiresIn: number;
  scope: string;
};

// What the token exchange audit event records, for the caller to record once the token is issued.
export type TSubjectTokenExchangeAudit = {
  orgId: string;
  user: { id: string; email: string | null; username: string };
  client: { id: string; clientId: string; name: string };
  subjectExternalId: string;
  tokenVersionId: string;
};

export type TExchangedToken = { accessToken: string; expiresIn: number; audit: TSubjectTokenExchangeAudit };

export type TOauthServerUrls = { issuer: string; mcpResource: string; siteMcpResource: string };

// A member's MCP client, as the org's connections list shows it. Its id is its session's.
export type TMcpConnection = {
  id: string;
  // Null for a session no OAuth client label names.
  clientId: string | null;
  clientName: string;
  scopes: string[];
  createdAt: Date;
  lastUsedAt: Date;
  isOrgMember: boolean;
  user: { id: string; email: string | null; username: string; firstName: string | null; lastName: string | null };
};

export type TListMcpConnectionsInput = {
  actor: TActorContext;
  offset: number;
  limit: number;
  search?: string;
};

export type TOauthAuthorizationService = {
  // What the consent page shows. Refuses the request the consent would refuse, so the user is not asked to approve it.
  getAuthorizeInfo(input: TAuthorizationRequest): Promise<TAuthorizeInfo>;
  // The authorization endpoint's check before it sends the user to the consent page: never to an unregistered redirect
  // URI (RFC 6749 section 3.1.2.4), and with the PKCE challenge a client that requires it must send.
  assertAuthorizationRedirect(input: TAuthorizationRequest & { codeChallenge?: string }): Promise<void>;
  // Issues an authorization code for the signed-in user and the URL to send it to.
  authorizeConsent(input: TConsentInput): Promise<TConsent>;
  redeemAuthorizationCode(
    input: TClientCredentials & { code: string; redirectUri?: string; codeVerifier?: string }
  ): Promise<TIssuedTokens>;
  refreshTokens(input: TClientCredentials & { refreshToken: string }): Promise<TIssuedTokens>;
  // RFC 8693: an access token for the user an OIDC token from the org's identity provider identifies.
  exchangeSubjectToken(input: TClientCredentials & { subjectToken: string; ip: string }): Promise<TExchangedToken>;
  // Checked on every MCP tool call, because turning MCP access off keeps existing connections.
  assertOrgMcpAccess(actor: TActorContext): Promise<void>;
  // Throws when SITE_URL is not set.
  getServerUrls(): TOauthServerUrls;
  // Whether a token bound to this resource may call the MCP endpoint: either of its addresses.
  isMcpResource(resource: string): boolean;
  // The protected resource metadata a 401 from the MCP endpoint points to, for a request on this host.
  getMcpResourceMetadataUrl(requestHost: string): string;
  // The MCP clients the org's members authorized, most recently used first. Needs permission to edit org settings,
  // since it shows every member's clients and access levels.
  listMcpConnections(input: TListMcpConnectionsInput): Promise<{ connections: TMcpConnection[]; totalCount: number }>;
  // Deletes the connection's session, so the client's next tool call and refresh fail. Needs permission to edit org
  // settings.
  revokeMcpConnection(input: { actor: TActorContext; connectionId: string }): Promise<TMcpConnection>;
};

const SESSION_PAGE_SIZE = 100;

const mcpTurnedOffFor = (orgName: string) =>
  `MCP access is turned off for the organization ${orgName}. An organization admin can turn it back on in Organization Settings.`;

// The decoded payload of a delegated refresh token. Its resource binding is signed as `aud`, which a first-party refresh
// token never carries.
type TDelegatedRefreshPayload = TVerifiedRefreshToken["decodedToken"] & { aud?: string };

// The session was revoked or signed out while the grant was being issued. Refused rather than failed, so the client
// signs in again instead of retrying a server error.
const sessionEnded = () =>
  new AuthenticationRefusedError({ name: "InvalidToken", message: "This session is no longer valid. Sign in again." });

// `isOrgMember` is listed either way: a removed member's tokens stop working, but their sessions survive and work again
// if they are added back, so an admin has to be able to see and revoke them.
const toMcpConnection = (
  { sessionUserAgent, scopes, userId, email, username, firstName, lastName, ...connection }: TOauthAuthorizationRow,
  isOrgMember: boolean
): TMcpConnection => ({
  ...connection,
  clientId: AuthorizationClient.clientIdFromSessionUserAgent(sessionUserAgent),
  scopes: scopes ?? [],
  isOrgMember,
  user: { id: userId, email, username, firstName, lastName }
});

// The authorization code, refresh and token exchange grants, and the consent that starts the first.
export class OauthAuthorizationService implements TOauthAuthorizationService {
  private readonly urls: OauthServerUrls;

  constructor(
    private readonly oauthClientStore: TOauthClientStore,
    private readonly oauthAuthorizationStore: TOauthAuthorizationStore,
    private readonly transactionRunner: TTransactionRunner<TOauthServerStores>,
    private readonly authorizationCodeCache: TAuthorizationCodeCache,
    private readonly clientMetadataDocumentClient: TClientMetadataDocumentClient,
    private readonly organizationsService: TOrganizationsService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly membershipService: TMembershipService,
    private readonly userService: TUserService,
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly sessionService: TSessionService,
    private readonly subjectTokenVerifier: Pick<TSubjectTokenVerifier, "verifySubjectToken">,
    private readonly mcpAccessMemo: ActorContextMemo<TOrganizationSettings | null>,
    private readonly config: TOauthAuthorizationServiceConfig
  ) {
    this.urls = new OauthServerUrls({ siteUrl: config.siteUrl, mcpServerUrl: config.mcpServerUrl });
  }

  async getAuthorizeInfo(input: TAuthorizationRequest): Promise<TAuthorizeInfo> {
    const { info } = await this.describeAuthorizationRequest(input);
    return info;
  }

  async assertAuthorizationRedirect({
    codeChallenge,
    ...request
  }: TAuthorizationRequest & { codeChallenge?: string }): Promise<void> {
    const { client } = await this.describeAuthorizationRequest(request);
    client.assertCodeChallengeSupplied(codeChallenge);
  }

  async authorizeConsent(input: TConsentInput): Promise<TConsent> {
    const client = await this.findAuthorizationClient(input.clientId);
    const resource = this.boundResourceFor(client, input);
    const orgId = client.orgId ?? input.orgId;

    client.assertCodeChallengeSupplied(input.codeChallenge);

    const scopeRequest = OauthScopeRequest.parse(input.scope);
    scopeRequest.assertGrantable({ isBoundToMcp: Boolean(resource) });
    if (resource) scopeRequest.assertGrantsMcpAccess();

    // A session the client org's sign-in policy refuses (enforced SSO, or another org's IdP) can't consent for it, and
    // neither can a user with no standing in that org.
    const user = await this.userService.findUser(input.userId);
    const consentActor = await this.actorContextService.forSession({
      principal: userPrincipal(
        { id: input.userId, username: user?.username ?? "", email: user?.email },
        input.authMethod,
        input.issuingRootOrgId
      ),
      orgId
    });
    await this.orgPermissionService.getOrgPermission({
      actor: consentActor,
      scope: OrganizationActionScope.ParentOrganization
    });

    const org = await assertOauthOrg(this.organizationsService, orgId);
    if (resource && !org.mcpEnabled) throw new PermissionDeniedError({ message: mcpTurnedOffFor(org.name) });

    if (!user) throw new AuthenticationRefusedError({ message: "User not found" });

    // The consent endpoint also accepts the access token issued right after password verification, before MFA. A code
    // issued from it would let anyone holding only the password mint OAuth tokens, so the session must have completed
    // the MFA the org requires of this user, or the org must trust the MFA its IdP performed.
    OauthAuthorizationService.assertConsentMfa(org, user, input);

    // Each MCP consent gets its own session. Sessions are otherwise shared per user, IP and client, so a second
    // connection (another org, another config) would rotate the first one's refresh token, and its next refresh would
    // look like token reuse and end both. It also gives each MCP connection its own row on the org's connections list,
    // with its own access level. The row is written in the session's transaction because the shared lookup skips MCP
    // sessions by that row, so a REST consent made before this code is exchanged can't land on the session either.
    const device = { userId: input.userId, ip: input.ip, userAgent: client.sessionUserAgent };
    const session = resource
      ? await this.transactionRunner.run(async ({ stores, tx }) => {
          const created = await this.sessionService.within(tx).createSession(device);
          await stores.oauthAuthorizationStore.insert(
            OauthAuthorization.create({
              sessionId: created.id,
              orgId,
              clientName: client.name,
              scopes: scopeRequest.scopes,
              resource: OauthAuthorizationResource.Mcp
            })
          );
          return created;
        })
      : await this.findOrCreateSharedSession(device);

    const code = AuthorizationCode.issue({
      clientId: client.clientId,
      orgId,
      userId: input.userId,
      authMethod: input.authMethod,
      issuingRootOrgId: input.issuingRootOrgId,
      isMfaVerified: input.isMfaVerified,
      mfaMethod: input.mfaMethod,
      tokenVersionId: session.id,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: input.codeChallengeMethod,
      scopes: scopeRequest.scopes,
      resource
    });
    await this.authorizationCodeCache.put(code);

    const callbackUrl = new URL(input.redirectUri);
    callbackUrl.searchParams.set("code", code.code);
    if (input.state) callbackUrl.searchParams.set("state", input.state);

    return {
      callbackUrl: callbackUrl.toString(),
      clientName: client.name,
      orgId,
      scopes: scopeRequest.scopes,
      resource
    };
  }

  async redeemAuthorizationCode({
    code: presentedCode,
    redirectUri,
    codeVerifier,
    ...credentials
  }: TClientCredentials & { code: string; redirectUri?: string; codeVerifier?: string }): Promise<TIssuedTokens> {
    const client = await this.findTokenClient(credentials, OauthGrantType.AuthorizationCode);

    const code = await this.authorizationCodeCache.consume(presentedCode);
    if (!code) throw new AuthenticationRefusedError({ message: "Invalid or expired authorization code" });

    code.assertRedeemableBy({
      clientId: client.clientId,
      redirectUri,
      codeVerifier,
      clientRequiresPkce: client.requirePkce
    });

    // A code outlives the consent that issued it, so one issued just before MCP access was turned off is refused here.
    if (code.resource) await this.assertCodeOrgAllowsMcp(code.orgId);

    // Consent may have created this session moments ago, on the primary, and the code is already spent, so a replica that
    // hasn't caught up would end the sign-in.
    const session = await this.sessionService.findSession(
      { id: code.tokenVersionId, userId: code.userId },
      { readFrom: ReadFrom.Primary }
    );
    if (!session) throw new AuthenticationRefusedError({ message: "User session not found" });

    const lifetimes = await this.resolveLifetimes(client, code.orgId);
    const { scopes } = code;

    const { accessToken, refreshToken } = this.sessionService.issueDelegatedTokens({
      claims: {
        oauthClientId: client.clientId,
        authMethod: code.authMethod,
        userId: code.userId,
        tokenVersionId: session.id,
        organizationId: code.orgId,
        issuingRootOrgId: code.issuingRootOrgId,
        isMfaVerified: code.isMfaVerified,
        mfaMethod: code.mfaMethod,
        scopes,
        resource: code.resource
      },
      access: { version: session.accessVersion, expiresIn: lifetimes.accessTokenExpiresIn },
      refresh: client.issuesRefreshTokens
        ? { version: session.refreshVersion, expiresIn: lifetimes.refreshTokenExpiresIn }
        : undefined
    });

    return { accessToken, refreshToken, expiresIn: lifetimes.accessTokenExpiresInSeconds, scope: scopes.join(" ") };
  }

  async refreshTokens({
    refreshToken: presentedToken,
    ...credentials
  }: TClientCredentials & { refreshToken: string }): Promise<TIssuedTokens> {
    const client = await this.findTokenClient(credentials, OauthGrantType.RefreshToken);

    const { decodedToken, session, isGraceHit } = await this.sessionService.verifyRefreshToken(presentedToken, {
      allowOauthClientToken: true
    });
    const { aud: resource } = decodedToken as TDelegatedRefreshPayload;

    if (decodedToken.oauthClientId !== client.clientId) {
      throw new AuthenticationRefusedError({ message: "Refresh token was not issued to this client" });
    }

    const { organizationId } = decodedToken;
    if (!organizationId) throw new AuthenticationRefusedError({ message: "Invalid refresh token" });

    await this.sessionService.assertRefreshTokenAccess(decodedToken);

    const lifetimes = await this.resolveLifetimes(client, organizationId);

    // Carry the originally-granted scopes forward; a refresh must never broaden delegation.
    const scopes = decodedToken.scopes ?? [];

    // Consent records new MCP connections. One made before oauth_authorizations existed gets its row here, from its
    // token's claims; a public client's name is only known at consent, so it is named after its host. An org's own
    // application may have shared that older session with a REST grant, which revoking the connection ends too. That is
    // still better than MCP access an admin can't see or revoke.
    if (resource) {
      const isRecorded = await this.oauthAuthorizationStore.insertIfMissing(
        OauthAuthorization.create({
          sessionId: session.id,
          orgId: organizationId,
          clientName: client instanceof PublicOauthClient ? client.host : client.name,
          scopes,
          resource: OauthAuthorizationResource.Mcp
        })
      );
      if (!isRecorded) throw sessionEnded();
    }

    // A grace hit returns no refresh_token, so the client keeps the one it holds (RFC 6749 section 6). Echoing the
    // presented token back would let a late grace response overwrite the newer token a concurrent request was just
    // issued, and the next refresh with it would revoke the session as reuse.
    const rotation = isGraceHit ? undefined : await this.sessionService.rotateRefreshToken(decodedToken, session);

    const { accessToken, refreshToken } = this.sessionService.issueDelegatedTokens({
      claims: {
        oauthClientId: client.clientId,
        authMethod: decodedToken.authMethod,
        userId: decodedToken.userId,
        tokenVersionId: session.id,
        organizationId,
        issuingRootOrgId: decodedToken.issuingRootOrgId,
        isMfaVerified: decodedToken.isMfaVerified,
        mfaMethod: decodedToken.mfaMethod,
        scopes,
        resource
      },
      access: { version: session.accessVersion, expiresIn: lifetimes.accessTokenExpiresIn },
      refresh:
        rotation && !rotation.isGraceHit
          ? { version: rotation.updatedSession.refreshVersion, expiresIn: lifetimes.refreshTokenExpiresIn }
          : undefined
    });

    return { accessToken, refreshToken, expiresIn: lifetimes.accessTokenExpiresInSeconds, scope: scopes.join(" ") };
  }

  // The SSO login path with the token handed over directly instead of collected through a browser redirect. With no
  // redirect URI, PKCE or browser session to anchor trust on, the audience check is all that stops any token the issuer
  // signed being replayed here.
  async exchangeSubjectToken({
    subjectToken,
    ip,
    ...credentials
  }: TClientCredentials & { subjectToken: string; ip: string }): Promise<TExchangedToken> {
    const client = await this.authenticateClient(credentials);
    client.assertGrantEnabled(OauthGrantType.TokenExchange);

    const audience = client.tokenExchangeAudience;
    if (!audience) {
      throw new OauthIssuanceFailedError({
        message:
          "This application has no token exchange audience configured, so subject tokens cannot be verified. Set one on the application under Organization Settings > OAuth Applications."
      });
    }

    const org = await assertOauthOrg(this.organizationsService, client.orgId);
    const { subject } = await this.verifySubjectToken({ orgId: org.id, subjectToken, expectedAudience: audience });

    const user = await this.findExchangeableUser(org.id, subject);
    await this.assertExchangeableMember(client.orgId, user);

    const exchangeActor = await this.actorContextService.forSession({
      principal: userPrincipal(user, AuthMethod.OIDC),
      orgId: client.orgId
    });
    await this.orgPermissionService.getOrgPermission({
      actor: exchangeActor,
      scope: OrganizationActionScope.ParentOrganization
    });

    if (MfaPolicy.forOrg(org).isRequiredFor(user) && !client.tokenExchangeIdpSatisfiesMfa) {
      throw new AuthenticationRefusedError({
        message:
          "Multi-factor authentication is required for this user, and this application has not been marked as relying on an identity provider that enforces it. An organization admin can enable that on the application under Organization Settings > OAuth Applications."
      });
    }

    const session = await this.findOrCreateSharedSession({ userId: user.id, ip, userAgent: client.sessionUserAgent });

    // The client was read off a replica; a rotation or a withdrawn grant committed meanwhile must still stop this token.
    const current = await this.oauthClientStore.findForUpdate(client.id);
    if (client.hasLostAuthority(current, OauthGrantType.TokenExchange)) {
      await this.sessionService.revokeSessionsByUserAgent(client.sessionUserAgent);
      throw new OauthGrantRefusedError(
        OauthGrantRefusalCode.InvalidClient,
        "This application's credentials or configuration changed while the token was being issued. Retry with the application's current client secret."
      );
    }

    const lifetimes = TokenLifetimes.resolve({
      instanceAccessTokenLifetime: this.config.accessTokenLifetime,
      instanceRefreshTokenLifetime: this.config.refreshTokenLifetime,
      clientAccessTokenTtl: client.accessTokenTTL,
      orgUserTokenExpiration: org.userTokenExpiration
    });

    const { accessToken } = this.sessionService.issueDelegatedTokens({
      claims: {
        oauthClientId: client.clientId,
        authMethod: AuthMethod.OIDC,
        userId: user.id,
        tokenVersionId: session.id,
        organizationId: client.orgId,
        issuingRootOrgId: client.orgId,
        isMfaVerified: client.tokenExchangeIdpSatisfiesMfa || undefined,
        delegation: OauthDelegationMode.Full
      },
      access: { version: session.accessVersion, expiresIn: lifetimes.accessTokenExpiresIn }
    });

    return {
      accessToken,
      expiresIn: lifetimes.accessTokenExpiresInSeconds,
      audit: {
        orgId: client.orgId,
        user: { id: user.id, email: user.email, username: user.username },
        client: { id: client.id, clientId: client.clientId, name: client.name },
        subjectExternalId: subject,
        tokenVersionId: session.id
      }
    };
  }

  async assertOrgMcpAccess(actor: TActorContext): Promise<void> {
    const orgId = actor.org.id;
    const org = await this.mcpAccessMemo.getOrCompute(actor, `mcp-access:${orgId}`, () =>
      this.organizationsService.findOrganizationSettings(orgId)
    );
    if (!org) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
    if (!org.mcpEnabled) throw new PermissionDeniedError({ message: mcpTurnedOffFor(org.name) });
  }

  getServerUrls(): TOauthServerUrls {
    return {
      issuer: this.urls.issuer,
      mcpResource: this.urls.mcpResource,
      siteMcpResource: this.urls.siteMcpResource
    };
  }

  isMcpResource(resource: string): boolean {
    return this.urls.isMcpResource(resource);
  }

  getMcpResourceMetadataUrl(requestHost: string): string {
    return this.urls.mcpResourceMetadataFor(requestHost);
  }

  async listMcpConnections({
    actor,
    offset,
    limit,
    search
  }: TListMcpConnectionsInput): Promise<{ connections: TMcpConnection[]; totalCount: number }> {
    await this.assertMcpConnectionPermission(actor);

    // From the primary: an admin reloads this list right after revoking a connection, and a replica that hasn't caught
    // up would show the revoked one again.
    const { authorizations, totalCount } = await this.oauthAuthorizationStore.findByOrg(
      { orgId: actor.org.id, resource: OauthAuthorizationResource.Mcp, search, offset, limit },
      { readFrom: ReadFrom.Primary }
    );
    const members = await this.membershipService.findUsersWithActiveOrgMembership(
      { orgId: actor.org.id, userIds: [...new Set(authorizations.map(({ userId }) => userId))] },
      { readFrom: ReadFrom.Primary }
    );

    return {
      connections: authorizations.map((authorization) =>
        toMcpConnection(authorization, members.has(authorization.userId))
      ),
      totalCount
    };
  }

  async revokeMcpConnection({
    actor,
    connectionId
  }: {
    actor: TActorContext;
    connectionId: string;
  }): Promise<TMcpConnection> {
    await this.assertMcpConnectionPermission(actor);

    const connection = await this.findMcpConnection(actor.org.id, connectionId);
    // Deleting the session revokes the connection, and its row goes with it. Missing and revoked a moment ago look the
    // same, so a repeated revoke is a 404 rather than a second audit entry.
    if (!connection || !(await this.sessionService.revokeSession({ id: connection.id, userId: connection.user.id }))) {
      throw new EntityNotFoundError({ message: `MCP connection with ID '${connectionId}' not found` });
    }

    return connection;
  }

  // From the primary, so a connection made a moment ago can be revoked.
  private async findMcpConnection(orgId: string, sessionId: string): Promise<TMcpConnection | null> {
    const authorization = await this.oauthAuthorizationStore.findOneInOrg(
      { orgId, sessionId, resource: OauthAuthorizationResource.Mcp },
      { readFrom: ReadFrom.Primary }
    );
    const session = authorization
      ? await this.sessionService.findSessionById(sessionId, { readFrom: ReadFrom.Primary })
      : null;
    if (!authorization || !session) return null;
    const [user, members] = await Promise.all([
      this.userService.findUser(session.userId, { readFrom: ReadFrom.Primary }),
      this.membershipService.findUsersWithActiveOrgMembership(
        { orgId, userIds: [session.userId] },
        { readFrom: ReadFrom.Primary }
      )
    ]);
    if (!user) return null;
    const { clientName, scopes } = authorization.toJSON();
    return toMcpConnection(
      {
        id: session.id,
        clientName,
        scopes,
        sessionUserAgent: session.userAgent,
        createdAt: session.createdAt,
        lastUsedAt: session.lastUsed,
        userId: user.id,
        email: user.email,
        username: user.username,
        firstName: user.firstName,
        lastName: user.lastName
      },
      members.has(user.id)
    );
  }

  // An MCP connection keeps its session to itself, so revoking the connection can't also end another grant that reused
  // it. The sessions come off a replica; one seen there committed with its row, so the rows are read from the primary.
  private async findOrCreateSharedSession(device: TSessionDevice): Promise<Session> {
    let afterId: string | undefined;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const sessions = await this.sessionService.pageSessionsByDevice(device, { afterId, limit: SESSION_PAGE_SIZE });
      // eslint-disable-next-line no-await-in-loop
      const recordedIds = await this.oauthAuthorizationStore.listRecordedSessionIds(
        sessions.map(({ id }) => id),
        { readFrom: ReadFrom.Primary }
      );
      const recorded = new Set(recordedIds);
      const shared = sessions.find(({ id }) => !recorded.has(id));
      if (shared) return shared;
      if (sessions.length < SESSION_PAGE_SIZE) return this.sessionService.createSession(device);
      afterId = sessions[sessions.length - 1].id;
    }
  }

  private async assertMcpConnectionPermission(actor: TActorContext): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.Settings });
  }

  private async describeAuthorizationRequest({ clientId, redirectUri, scope, resource }: TAuthorizationRequest) {
    const client = await this.findAuthorizationClient(clientId);
    const boundResource = this.boundResourceFor(client, { redirectUri, resource });

    // Scope problems surface up front so the consent screen can refuse rather than let the user approve a request
    // authorizeConsent will reject anyway.
    const scopeRequest = OauthScopeRequest.parse(scope);
    scopeRequest.assertGrantable({ isBoundToMcp: Boolean(boundResource) });

    // A registered client's org is known before sign-in, so its consent page can refuse up front. Not named, because
    // this endpoint has no session. A public client's org is the user's, which the consent page checks itself.
    if (client.orgId && boundResource && !(await assertOauthOrg(this.organizationsService, client.orgId)).mcpEnabled) {
      throw new PermissionDeniedError({
        message:
          "MCP access is turned off for the organization this application belongs to. An organization admin can turn it back on in Organization Settings."
      });
    }

    const info: TAuthorizeInfo = {
      clientName: client.name,
      clientDescription: client.description,
      publicClientHost: client instanceof PublicOauthClient ? client.host : null,
      requirePkce: client.requirePkce,
      requestedScopes: scopeRequest.describe()
    };
    return { client, info };
  }

  // Validates the request a user is about to consent to, and returns the resource (RFC 8707) to bind the token to.
  private boundResourceFor(
    client: AuthorizationClient,
    { redirectUri, resource }: { redirectUri: string; resource?: string }
  ): string | undefined {
    client.assertGrantEnabled(OauthGrantType.AuthorizationCode);
    client.assertRedirectUriRegistered(redirectUri);
    return client.boundResourceFor(resource, () => this.urls);
  }

  // A public client's metadata document is fetched on every authorization request rather than cached: the user is in
  // the flow, so a client that changed its metadata takes effect at once, and the token endpoint never needs it.
  private async findAuthorizationClient(clientId: string): Promise<AuthorizationClient> {
    if (PublicOauthClient.isMetadataDocumentUrl(clientId)) return this.clientMetadataDocumentClient.fetch(clientId);

    const client = await this.oauthClientStore.findByClientId(clientId);
    if (!client) throw new AuthenticationRefusedError({ message: "OAuth client not found" });
    return client;
  }

  // A public client authenticates with nothing but its ID: PKCE proves it started the flow it finishes, and only it
  // holds its refresh token.
  private async findTokenClient(
    { clientId, clientSecret }: TClientCredentials,
    grantType: OauthGrantType
  ): Promise<AuthorizationClient> {
    const client =
      clientId && !clientSecret && PublicOauthClient.isMetadataDocumentUrl(clientId)
        ? PublicOauthClient.forTokenRequest(clientId)
        : await this.authenticateClient({ clientId, clientSecret });
    client.assertGrantEnabled(grantType);
    return client;
  }

  private async authenticateClient({ clientId, clientSecret }: TClientCredentials): Promise<OauthClient> {
    if (!clientId || !clientSecret) {
      throw new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidClient, "Missing OAuth client credentials.");
    }

    const client = await this.oauthClientStore.findByClientId(clientId);
    if (!client || !(await client.verifySecret(clientSecret))) {
      throw new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidClient, "Invalid OAuth client credentials.");
    }

    return client;
  }

  private static assertConsentMfa(org: TOrganizationSettings, user: User, input: TConsentInput): void {
    if (
      MfaPolicy.forOrg(org).requiresChallenge({
        user,
        authMethod: input.authMethod,
        idpMfaOrgId: input.idpMfaOrgId,
        isMfaVerified: input.isMfaVerified,
        mfaMethod: input.mfaMethod
      })
    ) {
      throw new AuthenticationRefusedError({
        message: "Multi-factor authentication is required before authorizing this application"
      });
    }
  }

  // At the token endpoint the switch being off refuses the grant (`invalid_grant`) rather than the caller.
  private async assertCodeOrgAllowsMcp(orgId: string): Promise<void> {
    const org = await this.organizationsService.findOrganizationSettings(orgId);
    if (!org) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
    if (!org.mcpEnabled)
      throw new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidGrant, mcpTurnedOffFor(org.name));
  }

  // An org that no longer exists has no session length of its own; its membership check refuses the user elsewhere.
  private async resolveLifetimes(client: AuthorizationClient, orgId: string): Promise<TokenLifetimes> {
    const org = await this.organizationsService.findOrganizationSettings(orgId);
    return TokenLifetimes.resolve({
      instanceAccessTokenLifetime: this.config.accessTokenLifetime,
      instanceRefreshTokenLifetime: this.config.refreshTokenLifetime,
      clientAccessTokenTtl: client.accessTokenTTL,
      orgUserTokenExpiration: org?.userTokenExpiration ?? null
    });
  }

  // A verifier fault is the org's configuration or its identity provider, which the caller can do nothing about, so it
  // is reported as such, with its message.
  private async verifySubjectToken(input: { orgId: string; subjectToken: string; expectedAudience: string }) {
    try {
      return await this.subjectTokenVerifier.verifySubjectToken(input);
    } catch (error) {
      if (error instanceof ExternalSystemError) {
        throw new OauthIssuanceFailedError({ message: error.message, cause: error });
      }
      throw error;
    }
  }

  private async findExchangeableUser(orgId: string, subject: string): Promise<User> {
    const alias = await this.federatedAccountService.findAlias({
      externalId: subject,
      orgId,
      aliasType: UserAliasType.OIDC
    });

    if (!alias) {
      throw new AuthenticationRefusedError({
        message:
          "The user this token identifies has not signed in to Infisical through your organization's OIDC SSO yet. They need to complete a browser sign-in once before an application can act on their behalf."
      });
    }

    if (!alias.isEmailVerified) {
      throw new AuthenticationRefusedError({
        message:
          "The user this token identifies has not verified their identity with your organization's OIDC SSO. They need to complete a browser sign-in once before an application can act on their behalf."
      });
    }

    const user = await this.userService.findUser(alias.userId);
    if (!user) {
      throw new AuthenticationRefusedError({
        message: "The user this token identifies no longer has an Infisical account."
      });
    }

    if (!user.isAccepted) {
      throw new AuthenticationRefusedError({
        message: "The user this token identifies has not completed Infisical account setup."
      });
    }

    if (user.isLocked()) {
      throw new AuthenticationRefusedError({
        message:
          "The Infisical account for the user this token identifies is locked, so an application cannot act on their behalf. They can unlock it by resetting their password."
      });
    }

    return user;
  }

  private async assertExchangeableMember(orgId: string, user: User): Promise<void> {
    const membership = await this.membershipService.findEffectiveOrgMembership({
      actor: Actor.user(user.id),
      orgId,
      anyStatus: true
    });

    if (!membership) {
      throw new AuthenticationRefusedError({
        message: "The user this token identifies is not a member of this application's organization."
      });
    }

    if (membership.status === OrgMembershipStatus.Invited) {
      throw new AuthenticationRefusedError({
        message:
          "The user this token identifies has been invited to this application's organization but has not joined it yet."
      });
    }

    if (!membership.isActive) {
      throw new AuthenticationRefusedError({
        message:
          "The membership of the user this token identifies has been deactivated in this organization, so an application cannot act on their behalf."
      });
    }
  }
}
