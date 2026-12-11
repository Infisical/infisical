import { RuleViolationError } from "@app/domains/lib/errors";
import { OauthGrantType } from "@app/lib/auth/oauth";
import { removeTrailingSlash } from "@app/lib/fn";

import { OauthGrantRefusalCode, OauthGrantRefusedError } from "./oauth-grant-refused-error";
import { OauthServerUrls } from "./oauth-server-urls";
import { RedirectUri } from "./redirect-uri";

const SESSION_USER_AGENT_PREFIX = "Infisical OAuth - ";

// What the authorization code and refresh grants need from a client: an application an admin registered (`OauthClient`),
// or a public client described by its metadata document (`PublicOauthClient`). A public client belongs to no org; the
// user grants it the one they are signed in to.
export abstract class AuthorizationClient {
  // The longest client ID whose session label still fits auth_token_sessions.userAgent (varchar 255).
  static readonly MAX_CLIENT_ID_LENGTH = 255 - SESSION_USER_AGENT_PREFIX.length;

  // What every OAuth client's session label starts with, so a search can be anchored after it.
  static readonly SESSION_USER_AGENT_PREFIX = SESSION_USER_AGENT_PREFIX;

  // The redirect flow. A registered client created without naming its grants gets these, so callers written before
  // grants could be chosen keep registering redirect-flow applications; a public client always has them.
  static readonly DEFAULT_GRANT_TYPES: readonly OauthGrantType[] = [
    OauthGrantType.AuthorizationCode,
    OauthGrantType.RefreshToken
  ];

  abstract get clientId(): string;

  abstract get name(): string;

  abstract get description(): string | null;

  abstract get orgId(): string | null;

  abstract get requirePkce(): boolean;

  abstract get grantTypes(): OauthGrantType[];

  abstract get accessTokenTTL(): number;

  protected abstract get registeredRedirectUris(): string[];

  // OAuth token sessions are tagged with this userAgent so they are distinguishable from first-party browser sessions
  // and from other clients. Deleting a client revokes its sessions by this exact value, so the format must stay in
  // sync between session creation and revocation.
  get sessionUserAgent(): string {
    return `${SESSION_USER_AGENT_PREFIX}${this.clientId}`;
  }

  // The client a session was issued to, read back from its label. Null for a session no OAuth client holds.
  static clientIdFromSessionUserAgent(userAgent?: string | null): string | null {
    return userAgent?.startsWith(SESSION_USER_AGENT_PREFIX) ? userAgent.slice(SESSION_USER_AGENT_PREFIX.length) : null;
  }

  get issuesRefreshTokens(): boolean {
    return this.isGrantEnabled(OauthGrantType.RefreshToken);
  }

  isGrantEnabled(grantType: OauthGrantType): boolean {
    return this.grantTypes.includes(grantType);
  }

  assertGrantEnabled(grantType: OauthGrantType): void {
    if (!this.isGrantEnabled(grantType)) {
      throw new OauthGrantRefusedError(
        OauthGrantRefusalCode.UnauthorizedClient,
        `This application is not registered for the '${grantType}' grant type.`
      );
    }
  }

  assertRedirectUriRegistered(redirectUri: string): void {
    if (!RedirectUri.isRegisteredIn(this.registeredRedirectUris, redirectUri)) {
      throw new RuleViolationError({ message: "Redirect URI is not registered for this OAuth client" });
    }
  }

  assertCodeChallengeSupplied(codeChallenge: string | undefined): void {
    if (this.requirePkce && !codeChallenge) {
      throw new RuleViolationError({ message: "This OAuth client requires PKCE (code_challenge is missing)" });
    }
  }

  // The resource (RFC 8707) a token is bound to: the MCP server, at whichever of its addresses the client named, or none
  // for a registered client that names nothing. `mcpServer` is a function because building its URLs needs SITE_URL,
  // which only a request that reaches this far has to have set.
  boundResourceFor(
    requested: string | undefined,
    mcpServer: () => Pick<OauthServerUrls, "mcpResource" | "isMcpResource">
  ): string | undefined {
    if (requested === undefined) {
      // No admin reviewed a public client, so the MCP server is the only thing it can be granted.
      if (this.orgId === null) {
        throw new RuleViolationError({
          message: `This application can only be given access to the Infisical MCP server, and its request does not name it. The application must send 'resource=${mcpServer().mcpResource}'.`
        });
      }
      return undefined;
    }

    const urls = mcpServer();
    if (!urls.isMcpResource(requested)) {
      throw new RuleViolationError({
        message: `Unsupported resource '${requested}'. Tokens can only be issued for the Infisical MCP server, '${urls.mcpResource}'.`
      });
    }

    // The token is bound to the address the client connected to, since both are accepted.
    return removeTrailingSlash(requested);
  }
}
