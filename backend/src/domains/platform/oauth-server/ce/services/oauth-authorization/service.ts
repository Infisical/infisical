import { OrganizationActionScope } from "@app/db/schemas";
import { TActorContextBase } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, PermissionDeniedError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import {
  TActorContextService,
  TOrganizationSettings,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { MfaPolicy, TSessionService, TUserService, User } from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { OauthGrantType } from "@app/lib/auth/oauth";
import { OauthScope } from "@app/lib/auth/oauth-scopes";
import { userPrincipal } from "@app/lib/auth/principal";

import { AuthorizationClient } from "../../models/authorization-client";
import { AuthorizationCode } from "../../models/authorization-code";
import { OauthAuthorization, OauthAuthorizationResource } from "../../models/oauth-authorization";
import { OauthScopeRequest } from "../../models/oauth-scope-request";
import { OauthServerUrls } from "../../models/oauth-server-urls";
import { PublicOauthClient } from "../../models/public-oauth-client";
import {
  TAuthorizationCodeCache,
  TClientMetadataDocumentClient,
  TOauthAuthorizationStore,
  TOauthClientStore,
  TOauthServerStores
} from "../dependencies";
import { mcpTurnedOffFor } from "../helpers/mcp-access";
import { assertOauthOrg } from "../helpers/oauth-org";
import { findOrCreateSharedSession } from "../helpers/shared-session";

export type TOauthAuthorizationServiceConfig = {
  siteUrl?: string;
  mcpServerUrl?: string;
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

export type TOauthServerUrls = { issuer: string; mcpResource: string; siteMcpResource: string };

export type TOauthAuthorizationService = {
  // What the consent page shows. Refuses the request the consent would refuse, so the user is not asked to approve it.
  getAuthorizeInfo(input: TAuthorizationRequest): Promise<TAuthorizeInfo>;
  // The authorization endpoint's check before it sends the user to the consent page: never to an unregistered redirect
  // URI (RFC 6749 section 3.1.2.4), and with the PKCE challenge a client that requires it must send.
  assertAuthorizationRedirect(input: TAuthorizationRequest & { codeChallenge?: string }): Promise<void>;
  authorizeConsent(input: TConsentInput): Promise<TConsent>;
  // Throws when SITE_URL is not set.
  getServerUrls(): TOauthServerUrls;
  // Whether a token bound to this resource may call the MCP endpoint: either of its addresses.
  isMcpResource(resource: string): boolean;
  // The protected resource metadata a 401 from the MCP endpoint points to, for a request on this host.
  getMcpResourceMetadataUrl(requestHost: string): string;
};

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
    private readonly userService: TUserService,
    private readonly sessionService: TSessionService,
    config: TOauthAuthorizationServiceConfig
  ) {
    this.urls = OauthServerUrls.fromConfig({ siteUrl: config.siteUrl, mcpServerUrl: config.mcpServerUrl });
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

    // Consent also accepts the pre-MFA access token, so without this a password alone could mint OAuth tokens. The
    // session must have done the MFA the org requires, or the org must trust its IdP's MFA.
    OauthAuthorizationService.assertConsentMfa(org, user, input);

    // Each MCP consent gets its own session. A shared one (per user, IP and client) would let a second connection
    // rotate the first's refresh token, whose next refresh then looks like reuse and ends both. The row goes in the
    // session's transaction because the shared lookup skips MCP sessions by that row, so a REST consent can't land on
    // it either.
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
      : await findOrCreateSharedSession(this.sessionService, this.oauthAuthorizationStore, device);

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

  private async describeAuthorizationRequest({ clientId, redirectUri, scope, resource }: TAuthorizationRequest) {
    const client = await this.findAuthorizationClient(clientId);
    const boundResource = this.boundResourceFor(client, { redirectUri, resource });

    // Scope problems surface up front so the consent screen can refuse rather than let the user approve a request
    // authorizeConsent will reject anyway.
    const scopeRequest = OauthScopeRequest.parse(scope);
    scopeRequest.assertGrantable({ isBoundToMcp: Boolean(boundResource) });

    // A registered client's org is known before sign-in, so refuse up front (without naming the org, since there's no
    // session). A public client's org is the user's, which the consent page checks itself.
    if (client.orgId && boundResource && !(await assertOauthOrg(this.organizationsService, client.orgId)).mcpEnabled) {
      throw new PermissionDeniedError({
        message:
          "MCP access is turned off for the organization this application belongs to. An organization admin can turn it back on in Organization Settings."
      });
    }

    const info: TAuthorizeInfo = {
      clientName: client.name,
      clientDescription: client.description,
      publicClientHost: client.publicClientHost,
      requirePkce: client.requirePkce,
      requestedScopes: scopeRequest.describe()
    };
    return { client, info };
  }

  // Returns the resource (RFC 8707) to bind the token to.
  private boundResourceFor(
    client: AuthorizationClient,
    { redirectUri, resource }: { redirectUri: string; resource?: string }
  ): string | undefined {
    client.assertGrantEnabled(OauthGrantType.AuthorizationCode);
    client.assertRedirectUriRegistered(redirectUri);
    return client.boundResourceFor(resource, () => this.urls);
  }

  // A public client's document isn't cached: the user is in the flow, so a changed document takes effect at once, and
  // the token endpoint never needs it.
  private async findAuthorizationClient(clientId: string): Promise<AuthorizationClient> {
    if (PublicOauthClient.isMetadataDocumentUrl(clientId)) return this.clientMetadataDocumentClient.fetch(clientId);

    const client = await this.oauthClientStore.findByClientId(clientId);
    if (!client) throw new AuthenticationRefusedError({ message: "OAuth client not found" });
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
}
