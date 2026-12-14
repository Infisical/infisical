// What a session's tokens were issued for. Stored as a word rather than the MCP server's URL, which changes with the
// instance's address.
export enum OauthAuthorizationResource {
  Mcp = "mcp"
}

export type TOauthAuthorizationRecord = {
  sessionId: string;
  orgId: string;
  clientName: string;
  scopes: string[];
  resource: OauthAuthorizationResource;
};

// The grant a session's tokens carry, which the session row holds none of: the org, the client's name, the scopes and
// the resource. One per session, deleted with it. Only MCP connections are recorded today.
export class OauthAuthorization {
  private constructor(
    private readonly sessionId: string,
    private readonly orgId: string,
    readonly clientName: string,
    private readonly grantedScopes: string[],
    private readonly resource: OauthAuthorizationResource
  ) {}

  static create({ sessionId, orgId, clientName, scopes, resource }: TOauthAuthorizationRecord): OauthAuthorization {
    return new OauthAuthorization(sessionId, orgId, clientName, [...scopes], resource);
  }

  static restore({ sessionId, orgId, clientName, scopes, resource }: TOauthAuthorizationRecord): OauthAuthorization {
    return new OauthAuthorization(sessionId, orgId, clientName, [...scopes], resource);
  }

  get scopes(): string[] {
    return [...this.grantedScopes];
  }

  toJSON(): TOauthAuthorizationRecord {
    return {
      sessionId: this.sessionId,
      orgId: this.orgId,
      clientName: this.clientName,
      scopes: [...this.grantedScopes],
      resource: this.resource
    };
  }
}
