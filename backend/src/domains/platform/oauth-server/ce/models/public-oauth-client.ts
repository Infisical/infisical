import { OauthGrantType } from "@app/lib/auth/oauth";

import { AuthorizationClient } from "./authorization-client";

export type TPublicOauthClientRecord = {
  clientId: string;
  name: string;
  redirectUris: string[];
};

// A client with no registration here (an MCP client such as Claude) that identifies itself with an https URL serving
// its metadata (OAuth Client ID Metadata Documents). It has no secret: PKCE proves it started the flow it finishes, and
// only it holds its refresh token. Its access tokens stay short, since no admin set a lifetime for them.
export class PublicOauthClient extends AuthorizationClient {
  // No admin set a lifetime and there is no secret, so access tokens stay short; the refresh token keeps it signed in.
  static readonly ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

  private constructor(private readonly record: TPublicOauthClientRecord) {
    super();
  }

  // Generated client IDs never look like this.
  static isMetadataDocumentUrl(clientId: string): boolean {
    try {
      const url = new URL(clientId);
      return url.protocol === "https:" && url.pathname !== "/";
    } catch {
      return false;
    }
  }

  // The client described by its metadata document, which the caller has fetched and checked.
  static fromMetadataDocument(record: TPublicOauthClientRecord): PublicOauthClient {
    return new PublicOauthClient({ ...record, redirectUris: [...record.redirectUris] });
  }

  // The token endpoint never fetches the document: the code the client presents carries what the consent decided, so
  // the client ID is all it knows of the client.
  static forTokenRequest(clientId: string): PublicOauthClient {
    return new PublicOauthClient({ clientId, name: clientId, redirectUris: [] });
  }

  get clientId(): string {
    return this.record.clientId;
  }

  get name(): string {
    return this.record.name;
  }

  // Nobody in an org described it.
  // eslint-disable-next-line class-methods-use-this
  get description(): null {
    return null;
  }

  // It belongs to no org: the user grants it the one they are signed in to.
  // eslint-disable-next-line class-methods-use-this
  get orgId(): null {
    return null;
  }

  // eslint-disable-next-line class-methods-use-this
  get requirePkce(): boolean {
    return true;
  }

  // eslint-disable-next-line class-methods-use-this
  get grantTypes(): OauthGrantType[] {
    return [...AuthorizationClient.DEFAULT_GRANT_TYPES];
  }

  // eslint-disable-next-line class-methods-use-this
  get accessTokenTTL(): number {
    return PublicOauthClient.ACCESS_TOKEN_TTL_SECONDS;
  }

  // The consent screen names where the client's details came from, since nobody in the org vetted them.
  get host(): string {
    return new URL(this.record.clientId).hostname;
  }

  protected get registeredRedirectUris(): string[] {
    return this.record.redirectUris;
  }

  toJSON(): TPublicOauthClientRecord {
    return { ...this.record, redirectUris: [...this.record.redirectUris] };
  }
}
