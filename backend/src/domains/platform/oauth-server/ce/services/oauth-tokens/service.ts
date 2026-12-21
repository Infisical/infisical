import { ReadFrom } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, EntityNotFoundError } from "@app/domains/lib/errors";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { TSessionService } from "@app/domains/platform/user-accounts/ce/module";
import { OauthGrantType, OauthProductResource } from "@app/lib/auth/oauth";

import { AuthorizationClient } from "../../models/authorization-client";
import { DelegatedGrant } from "../../models/delegated-grant";
import { OauthAuthorization, OauthAuthorizationResource } from "../../models/oauth-authorization";
import { OauthGrantRefusalCode, OauthGrantRefusedError } from "../../models/oauth-grant-refused-error";
import { OauthServerUrls } from "../../models/oauth-server-urls";
import { PublicOauthClient } from "../../models/public-oauth-client";
import { TokenLifetimes } from "../../models/token-lifetimes";
import {
  TAuthorizationCodeCache,
  TOauthAuthorizationStore,
  TOauthClientStore,
  TOauthResourceProviderRegistry
} from "../dependencies";
import { authenticateOauthClient, TClientCredentials } from "../helpers/client-authentication";
import { mcpTurnedOffFor } from "../helpers/mcp-access";

export type TOauthTokenServiceConfig = {
  // JWT_AUTH_LIFETIME and JWT_REFRESH_LIFETIME, which cap what any application issues.
  accessTokenLifetime: string;
  refreshTokenLifetime: string;
  // Tell a token for the MCP endpoint apart from one for a product's resource.
  siteUrl?: string;
  mcpServerUrl?: string;
};

export type TIssuedTokens = {
  accessToken: string;
  // Absent when the client is not registered for the refresh grant, or on a refresh the session answered from its
  // grace window: the client keeps the refresh token it holds.
  refreshToken?: string;
  expiresIn: number;
  scope: string;
};

// The token endpoint's redirect-flow grants: `authorization_code` and `refresh_token`.
export type TOauthTokenService = {
  redeemAuthorizationCode(
    input: TClientCredentials & { code: string; redirectUri?: string; codeVerifier?: string }
  ): Promise<TIssuedTokens>;
  refreshTokens(input: TClientCredentials & { refreshToken: string }): Promise<TIssuedTokens>;
};

// The session was revoked or signed out while the grant was being issued. Refused rather than failed, so the client
// signs in again instead of retrying a server error.
const sessionEnded = () =>
  new AuthenticationRefusedError({ name: "InvalidToken", message: "This session is no longer valid. Sign in again." });

export class OauthTokenService implements TOauthTokenService {
  private readonly urls: OauthServerUrls;

  constructor(
    private readonly oauthClientStore: TOauthClientStore,
    private readonly oauthAuthorizationStore: TOauthAuthorizationStore,
    private readonly authorizationCodeCache: TAuthorizationCodeCache,
    private readonly resourceProviderRegistry: TOauthResourceProviderRegistry,
    private readonly organizationsService: TOrganizationsService,
    private readonly sessionService: TSessionService,
    private readonly config: TOauthTokenServiceConfig
  ) {
    this.urls = OauthServerUrls.fromConfig({ siteUrl: config.siteUrl, mcpServerUrl: config.mcpServerUrl });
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
    // That switch is for Infisical's own MCP server; a product's resource answers to the product.
    if (code.resource && !code.resourceKind) await this.assertCodeOrgAllowsMcp(code.orgId);

    // Consent may have created this session moments ago, on the primary, and the code is already spent, so a replica that
    // hasn't caught up would end the sign-in.
    const session = await this.sessionService.findSession(
      { id: code.tokenVersionId, userId: code.userId },
      { readFrom: ReadFrom.Primary }
    );
    if (!session) throw new AuthenticationRefusedError({ message: "User session not found" });

    const grant = DelegatedGrant.fromAuthorizationCode(code);
    const lifetimes = await this.resolveLifetimes(client, grant.orgId);

    const { accessToken, refreshToken } = this.sessionService.issueDelegatedTokens({
      claims: grant.claimsFor({ clientId: client.clientId, sessionId: session.id }),
      access: { version: session.accessVersion, expiresIn: lifetimes.accessTokenExpiresIn },
      refresh: client.issuesRefreshTokens
        ? { version: session.refreshVersion, expiresIn: lifetimes.refreshTokenExpiresIn }
        : undefined
    });

    return { accessToken, refreshToken, expiresIn: lifetimes.accessTokenExpiresInSeconds, scope: grant.scope };
  }

  async refreshTokens({
    refreshToken: presentedToken,
    ...credentials
  }: TClientCredentials & { refreshToken: string }): Promise<TIssuedTokens> {
    const client = await this.findTokenClient(credentials, OauthGrantType.RefreshToken);

    const { decodedToken, session, isGraceHit } = await this.sessionService.verifyRefreshToken(presentedToken, {
      allowOauthClientToken: true
    });
    const tokenGrant = DelegatedGrant.fromRefreshToken(decodedToken, client.clientId);

    await this.sessionService.assertRefreshTokenAccess(decodedToken);

    const lifetimes = await this.resolveLifetimes(client, tokenGrant.orgId);

    const productResource = await this.findProductResource(decodedToken, tokenGrant, session.id);
    if (productResource) await this.assertProviderAllowsRefresh(productResource, tokenGrant, session.id);
    const grant = productResource ? tokenGrant.forProductResource(productResource) : tokenGrant;

    // A connection made before oauth_authorizations existed gets its row here (a public client is named after its host,
    // since its name is only known at consent). That older session may be shared with a REST grant, which revoking the
    // connection ends too, but that beats MCP access an admin can't see or revoke.
    if (grant.resource && !productResource) {
      const isRecorded = await this.oauthAuthorizationStore.insertIfMissing(
        OauthAuthorization.create({
          sessionId: session.id,
          orgId: grant.orgId,
          clientName: client.publicClientHost ?? client.name,
          scopes: grant.scopes,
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
      claims: grant.claimsFor({ clientId: client.clientId, sessionId: session.id }),
      access: { version: session.accessVersion, expiresIn: lifetimes.accessTokenExpiresIn },
      refresh:
        rotation && !rotation.isGraceHit
          ? { version: rotation.updatedSession.refreshVersion, expiresIn: lifetimes.refreshTokenExpiresIn }
          : undefined
    });

    return { accessToken, refreshToken, expiresIn: lifetimes.accessTokenExpiresInSeconds, scope: grant.scope };
  }

  // The product resource a refreshed session signed in to, if any. Decided by the session's recorded grant, not by the
  // token's claims: a token re-signed by a pod from before the claim existed has lost it, and would be recorded below
  // as an Infisical MCP connection. Only a token that could be a product's is looked up, so core's own tokens refresh
  // with the queries they always had. Read on the primary, since a consent a moment ago may not have reached the
  // replica and a missing row would end the sign-in.
  private async findProductResource(
    decodedToken: Parameters<typeof DelegatedGrant.fromRefreshToken>[0],
    grant: DelegatedGrant,
    sessionId: string
  ): Promise<OauthProductResource | undefined> {
    const claimsProductResource = DelegatedGrant.claimsProductResource(decodedToken);
    const mayBeProductResource =
      claimsProductResource || Boolean(grant.resource && !this.urls.isAnySpellingOfMcpResource(grant.resource));
    if (!mayBeProductResource) return undefined;

    const authorization = await this.oauthAuthorizationStore.findBySessionId(sessionId, { readFrom: ReadFrom.Primary });
    const productResource = authorization?.productResource;
    if (!productResource) {
      if (claimsProductResource) throw sessionEnded();
      return undefined;
    }
    if (!grant.resource || authorization?.orgId !== grant.orgId) throw sessionEnded();
    return productResource;
  }

  // A refusal ends the sign-in, and with it every record that points at its session, so the product shows it as
  // ended. An error the provider throws fails only this refresh.
  private async assertProviderAllowsRefresh(
    productResource: OauthProductResource,
    grant: DelegatedGrant,
    sessionId: string
  ): Promise<void> {
    const provider = this.resourceProviderRegistry.find(productResource);
    if (!provider || !grant.resource) throw sessionEnded();

    const check = await provider.checkRefresh({
      resourceUrl: grant.resource,
      orgId: grant.orgId,
      userId: grant.userId,
      tokenSessionId: sessionId
    });
    if (check.refused) {
      await this.sessionService.revokeSession({ id: sessionId, userId: grant.userId });
      throw new AuthenticationRefusedError({ name: "InvalidToken", message: check.reason });
    }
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
        : await authenticateOauthClient(this.oauthClientStore, { clientId, clientSecret });
    client.assertGrantEnabled(grantType);
    return client;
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
}
