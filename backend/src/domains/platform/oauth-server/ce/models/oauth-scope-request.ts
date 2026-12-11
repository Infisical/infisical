import { RuleViolationError } from "@app/domains/lib/errors";
import { OauthScope } from "@app/lib/auth/oauth-scopes";

// OAuth applications using the REST API have only ever been offered secrets:read. Scopes that serve only the MCP tools
// are granted only to tokens bound to the MCP endpoint; offering them to every OAuth application is a separate
// decision.
const SCOPE_CATALOG: Record<OauthScope, { description: string; mcpOnly: boolean }> = {
  [OauthScope.SecretsDescribe]: {
    description:
      "See projects, environments, folders, secret imports, secrets, dynamic secrets, insights and audit logs, without secret values",
    mcpOnly: true
  },
  [OauthScope.SecretsWrite]: {
    description:
      "Create, change and delete secrets, environments, secret imports and dynamic secrets, attach gateways to dynamic secrets, create, renew and revoke dynamic secret leases, create folders, and create projects",
    mcpOnly: true
  },
  [OauthScope.SecretsRead]: {
    description: "Read secrets, folders, imports, insights, and audit logs, and list dynamic secrets",
    mcpOnly: false
  }
};

const isCatalogScope = (value: string): value is OauthScope =>
  Object.prototype.hasOwnProperty.call(SCOPE_CATALOG, value);

// The scopes a client asked for: a space-delimited string (RFC 6749 section 3.3), split, de-duplicated and sorted into
// the ones the catalog names and the ones it does not.
export class OauthScopeRequest {
  private constructor(
    private readonly recognized: readonly OauthScope[],
    private readonly unrecognized: readonly string[]
  ) {}

  static parse(raw?: string): OauthScopeRequest {
    const seen = new Set<string>();
    const recognized: OauthScope[] = [];
    const unrecognized: string[] = [];

    (raw ?? "")
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((value) => {
        const keep = Boolean(value) && !seen.has(value);
        seen.add(value);
        return keep;
      })
      .forEach((value) => {
        if (isCatalogScope(value)) recognized.push(value);
        else unrecognized.push(value);
      });

    return new OauthScopeRequest(recognized, unrecognized);
  }

  get scopes(): OauthScope[] {
    return [...this.recognized];
  }

  // Refuses a scope the catalog does not name (RFC 6749 invalid_scope) rather than silently dropping it and issuing a
  // token narrower than the client expects, and a scope that serves only the MCP server when the token is not bound to
  // it.
  assertGrantable({ isBoundToMcp }: { isBoundToMcp: boolean }): void {
    if (this.unrecognized.length) {
      throw new RuleViolationError({ message: `Unsupported OAuth scope(s): ${this.unrecognized.join(", ")}` });
    }

    const mcpOnlyScopes = this.recognized.filter((scope) => SCOPE_CATALOG[scope].mcpOnly);
    if (!isBoundToMcp && mcpOnlyScopes.length) {
      throw new RuleViolationError({
        message: `The ${mcpOnlyScopes.join(", ")} scope(s) can only be granted to clients of the Infisical MCP server.`
      });
    }
  }

  // Separate from assertGrantable because only consent decides the token's scopes: the authorize redirect looks at the
  // request before the consent page has added any.
  assertGrantsMcpAccess(): void {
    if (!this.recognized.length) {
      throw new RuleViolationError({
        message: `The Infisical MCP server needs at least one scope. Request ${OauthScope.SecretsDescribe}, ${OauthScope.SecretsRead} or ${OauthScope.SecretsWrite}.`
      });
    }
  }

  describe(): { scope: OauthScope; description: string }[] {
    return this.recognized.map((scope) => ({ scope, description: SCOPE_CATALOG[scope].description }));
  }
}
