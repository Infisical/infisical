import { TActorContextBase } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { AuthModeJwtTokenPayload, TSessionService, TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { canonicalizeOauthResourceUrl, OauthGrantType, OauthProductResource } from "@app/lib/auth/oauth";
import { userPrincipal } from "@app/lib/auth/principal";
import { crypto } from "@app/lib/crypto/cryptography";

import { AuthorizationClient } from "../../models/authorization-client";
import { AuthorizationCode } from "../../models/authorization-code";
import { OauthAuthorization } from "../../models/oauth-authorization";
import {
  TAuthorizationCodeCache,
  TClientMetadataDocumentClient,
  TOauthAuthorizationStore,
  TOauthClientStore,
  TOauthResourceProvider,
  TOauthResourceProviderRegistry,
  TOauthServerStores
} from "../dependencies";
import { findAuthorizationClient } from "../helpers/authorization-client";
import { assertConsentStanding, TConsentingSession } from "../helpers/consent-standing";

export type TOauthResourceServiceConfig = {
  // AUTH_SECRET: verifies the access tokens User Accounts signed for a product's resource.
  authSecret: string;
};

export type TResourceClient = {
  clientId: string;
  name: string;
  // Shown beside the name for every app, so a self-reported name can't pass as another app. Null for a registered
  // application.
  host: string | null;
  // A registered application belongs to one org and can be granted only that org, the same as core consent.
  orgId: string | null;
};

export type TResourceConsentInput = TConsentingSession & {
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge?: string;
  codeChallengeMethod?: "S256";
  // The org the sign-in is for. The product resolved the resource to it.
  orgId: string;
  ip: string;
  kind: OauthProductResource;
  // Already canonical (canonicalizeOauthResourceUrl); signed into the token as `aud`.
  resourceUrl: string;
  // Writes the product's own record of the sign-in, after its session is committed and before a code is issued. A
  // throw ends the session and issues nothing.
  recordSignIn(signIn: { tokenSessionId: string; clientId: string; clientName: string }): Promise<void>;
};

export type TResourceConsent = {
  callbackUrl: string;
  clientId: string;
  clientName: string;
  tokenSessionId: string;
};

export type TResourceSignIn = {
  userId: string;
  userEmail: string | null;
  orgId: string;
  rootOrgId: string;
  tokenSessionId: string;
  // As the check read it, for the caller to pass to `sessionService.markSessionUsed`.
  sessionLastUsed: Date;
  oauthClientId: string;
  expiresAt: Date | null;
};

// For a product that serves its own resource (RFC 8707) through this authorization server, such as an Agent Vault MCP
// gateway. The core `/authorize` and consent page serve only Infisical's MCP server; the product runs its own, resolves
// and checks the resource itself, and comes here for the client, the consent and the tokens' check.
export type TOauthResourceService = {
  // Once per kind, after the product's services are built.
  registerProvider(kind: OauthProductResource, provider: TOauthResourceProvider): void;
  // The app a product's consent page names. Refuses an unknown client or an unregistered redirect URI, so the page only
  // ever redirects to an address the client registered.
  getResourceClient(input: { clientId: string; redirectUri: string }): Promise<TResourceClient>;
  // The redirect for a refusal or Deny (RFC 6749 section 4.1.2.1), after the same checks.
  getResourceDenyUrl(input: { clientId: string; redirectUri: string; state?: string }): Promise<string>;
  authorizeResourceConsent(input: TResourceConsentInput): Promise<TResourceConsent>;
  // The only way a product accepts a token issued for its resource; products never decode one themselves. Every
  // refusal is an AuthenticationRefusedError, which the caller answers as "sign in again" rather than an outage.
  verifyResourceAccessToken(input: {
    accessToken: string;
    kind: OauthProductResource;
    orgId: string;
    resourceUrl: string;
  }): Promise<TResourceSignIn>;
};

type TAuthenticatedSession = Awaited<ReturnType<TSessionService["authenticateAccessToken"]>>;

const refused = (message: string) => new AuthenticationRefusedError({ message });

export class OauthResourceService implements TOauthResourceService {
  constructor(
    private readonly oauthClientStore: TOauthClientStore,
    private readonly oauthAuthorizationStore: TOauthAuthorizationStore,
    private readonly transactionRunner: TTransactionRunner<TOauthServerStores>,
    private readonly authorizationCodeCache: TAuthorizationCodeCache,
    private readonly clientMetadataDocumentClient: TClientMetadataDocumentClient,
    private readonly providerRegistry: TOauthResourceProviderRegistry,
    private readonly organizationsService: TOrganizationsService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly userService: TUserService,
    private readonly sessionService: TSessionService,
    private readonly config: TOauthResourceServiceConfig
  ) {}

  registerProvider(kind: OauthProductResource, provider: TOauthResourceProvider): void {
    this.providerRegistry.register(kind, provider);
  }

  async getResourceClient({ clientId, redirectUri }: { clientId: string; redirectUri: string }) {
    const client = await this.findRedirectableClient(clientId, redirectUri);
    return { clientId: client.clientId, name: client.name, host: client.publicClientHost, orgId: client.orgId };
  }

  async getResourceDenyUrl({
    clientId,
    redirectUri,
    state
  }: {
    clientId: string;
    redirectUri: string;
    state?: string;
  }): Promise<string> {
    await this.findRedirectableClient(clientId, redirectUri);
    const callbackUrl = new URL(redirectUri);
    callbackUrl.searchParams.set("error", "access_denied");
    if (state) callbackUrl.searchParams.set("state", state);
    return callbackUrl.toString();
  }

  async authorizeResourceConsent(input: TResourceConsentInput): Promise<TResourceConsent> {
    const client = await this.findRedirectableClient(input.clientId, input.redirectUri);
    if (!input.codeChallenge) {
      throw new RuleViolationError({ message: "This resource requires PKCE (code_challenge is missing)" });
    }
    if (client.orgId && client.orgId !== input.orgId) {
      throw new RuleViolationError({
        message: "This application belongs to another organization and can only be authorized there."
      });
    }
    if (canonicalizeOauthResourceUrl(input.resourceUrl) !== input.resourceUrl) {
      throw new RuleViolationError({ message: "The resource URL is not in canonical form." });
    }

    await assertConsentStanding(
      {
        organizationsService: this.organizationsService,
        actorContextService: this.actorContextService,
        orgPermissionService: this.orgPermissionService,
        userService: this.userService
      },
      input,
      input.orgId
    );

    // Its own session, like every MCP connection: shared sessions would rotate each other's refresh tokens. Recorded
    // with the session, because the shared lookup skips recorded sessions by that row.
    const session = await this.transactionRunner.run(async ({ stores, tx }) => {
      const created = await this.sessionService
        .within(tx)
        .createSession({ userId: input.userId, ip: input.ip, userAgent: client.sessionUserAgent });
      await stores.oauthAuthorizationStore.insert(
        OauthAuthorization.create({
          sessionId: created.id,
          orgId: input.orgId,
          clientName: client.name,
          scopes: [],
          resource: OauthAuthorization.resourceFor(input.kind)
        })
      );
      return created;
    });

    // The product writes its own tables in its own transaction, so the two can't commit together. No code exists yet,
    // so nothing can use the session in between, and ending it takes its recorded grant with it.
    try {
      await input.recordSignIn({ tokenSessionId: session.id, clientId: client.clientId, clientName: client.name });
    } catch (error) {
      await this.sessionService.revokeSession({ id: session.id, userId: input.userId });
      throw error;
    }

    const code = AuthorizationCode.issue({
      clientId: client.clientId,
      orgId: input.orgId,
      userId: input.userId,
      authMethod: input.authMethod,
      issuingRootOrgId: input.issuingRootOrgId,
      isMfaVerified: input.isMfaVerified,
      mfaMethod: input.mfaMethod,
      tokenVersionId: session.id,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: input.codeChallengeMethod,
      scopes: [],
      resource: input.resourceUrl,
      resourceKind: input.kind
    });
    await this.authorizationCodeCache.put(code);

    const callbackUrl = new URL(input.redirectUri);
    callbackUrl.searchParams.set("code", code.code);
    if (input.state) callbackUrl.searchParams.set("state", input.state);

    return {
      callbackUrl: callbackUrl.toString(),
      clientId: client.clientId,
      clientName: client.name,
      tokenSessionId: session.id
    };
  }

  async verifyResourceAccessToken({
    accessToken,
    kind,
    orgId,
    resourceUrl
  }: {
    accessToken: string;
    kind: OauthProductResource;
    orgId: string;
    resourceUrl: string;
  }): Promise<TResourceSignIn> {
    let token: AuthModeJwtTokenPayload;
    try {
      token = crypto.jwt().verify(accessToken, this.config.authSecret) as AuthModeJwtTokenPayload;
    } catch {
      throw refused("The access token is invalid or has expired. Sign in again.");
    }

    if (
      token.authTokenType !== AuthTokenType.ACCESS_TOKEN ||
      !token.oauthClientId ||
      token.oauthResourceKind !== kind ||
      token.aud !== resourceUrl ||
      token.organizationId !== orgId ||
      token.subOrganizationId
    ) {
      throw refused("This access token was not issued for this server. Sign in again.");
    }

    const { session, authorization } = await this.findSignIn(token);
    if (authorization?.productResource !== kind || authorization.orgId !== orgId) {
      throw refused("This sign-in has ended. Sign in again.");
    }

    // The product's own request is what passes the auth plugin, so the org's sign-in policy is applied to the token's
    // user here: the same refusal core's own MCP tokens get on every call.
    let actor: TActorContextBase;
    try {
      actor = await this.actorContextService.forSession({
        principal: userPrincipal(
          { id: session.user.id, username: session.user.username, email: session.user.email },
          token.authMethod,
          token.issuingRootOrgId
        ),
        orgId
      });
    } catch (error) {
      if (error instanceof PermissionDeniedError) {
        throw refused(
          "This organization requires you to sign in with its SSO. Connect the app again and sign in through your organization's SSO."
        );
      }
      if (error instanceof EntityNotFoundError) throw refused(`Sign-in refused: ${error.message}`);
      throw error;
    }

    return {
      userId: session.user.id,
      userEmail: session.user.email ?? null,
      orgId: actor.org.id,
      rootOrgId: actor.org.rootOrgId,
      tokenSessionId: session.tokenVersionId,
      sessionLastUsed: session.sessionLastUsed,
      oauthClientId: token.oauthClientId,
      expiresAt: token.exp ? new Date(token.exp * 1000) : null
    };
  }

  // The checks that make a redirect safe to send at all: a known client, the code grant, a registered redirect URI.
  // Shared by every path that ends with a redirect to the client, including a product's refusal and Deny.
  private async findRedirectableClient(clientId: string, redirectUri: string): Promise<AuthorizationClient> {
    const client = await findAuthorizationClient(this.oauthClientStore, this.clientMetadataDocumentClient, clientId);
    client.assertGrantEnabled(OauthGrantType.AuthorizationCode);
    client.assertRedirectUriRegistered(redirectUri);
    return client;
  }

  // The session and its recorded grant. Both were written a moment ago for a new sign-in and may not have reached the
  // replica, so a miss on either is answered from the primary before it is believed.
  private async findSignIn(
    token: AuthModeJwtTokenPayload
  ): Promise<{ session: TAuthenticatedSession; authorization: OauthAuthorization | null }> {
    const read = async (readFrom?: ReadFrom) => ({
      session: await this.sessionService.authenticateAccessToken(token, { readFrom }),
      authorization: await this.oauthAuthorizationStore.findBySessionId(token.tokenVersionId, { readFrom })
    });

    try {
      return await read()
        .then((found) => (found.authorization ? found : read(ReadFrom.Primary)))
        .catch((error) => {
          if (error instanceof AuthenticationRefusedError) return read(ReadFrom.Primary);
          throw error;
        });
    } catch (error) {
      if (
        error instanceof AuthenticationRefusedError ||
        error instanceof PermissionDeniedError ||
        error instanceof EntityNotFoundError
      ) {
        throw refused(`Sign-in refused: ${error.message}`);
      }
      throw error;
    }
  }
}
