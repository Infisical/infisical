import { RuleViolationError } from "@app/domains/lib/errors";
import { OauthScope } from "@app/lib/auth/oauth-scopes";

// REST API applications have only ever been offered secrets:read. MCP-only scopes go only to tokens bound to the MCP
// endpoint; offering them to every application is a separate decision.
const SCOPE_CATALOG: Record<OauthScope, { description: string; mcpOnly: boolean }> = {
  [OauthScope.SecretsDescribe]: {
    description:
      "See projects, environments, folders, secret imports, secrets and their version history, dynamic secrets, insights and audit logs, without secret values",
    mcpOnly: true
  },
  [OauthScope.SecretsWrite]: {
    description:
      "Create, change and delete secrets, environments, secret imports and dynamic secrets, attach gateways to dynamic secrets, create, renew and revoke dynamic secret leases, create folders, and create projects",
    mcpOnly: true
  },
  [OauthScope.SecretsRead]: {
    description:
      "Read secrets and their version history, folders, imports, insights, and audit logs, and list dynamic secrets",
    mcpOnly: false
  },
  [OauthScope.CertificateManagerRead]: {
    description:
      "See certificates and their chains, certificate requests, certificate authorities, certificate profiles, certificate policies, certificate syncs and applications, without private keys",
    mcpOnly: true
  },
  [OauthScope.CertificateManagerWrite]: {
    description:
      "Read certificate private keys; request, renew, revoke and delete certificates; create and delete certificate authorities, certificate profiles, certificate policies and certificate syncs; and create, change and delete applications",
    mcpOnly: true
  }
};

const isCatalogScope = (value: string): value is OauthScope =>
  Object.prototype.hasOwnProperty.call(SCOPE_CATALOG, value);

// RFC 6749 section 3.3 space-delimited scopes, de-duplicated and split into catalog and unknown ones.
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

  // Unknown scopes are refused (RFC 6749 invalid_scope) rather than dropped, which would issue a token narrower than
  // the client expects.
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

    if (
      this.recognized.includes(OauthScope.CertificateManagerWrite) &&
      !this.recognized.includes(OauthScope.CertificateManagerRead)
    ) {
      throw new RuleViolationError({
        message: `The ${OauthScope.CertificateManagerWrite} scope can only be granted with ${OauthScope.CertificateManagerRead}. Request both for Certificate Manager Full Access.`
      });
    }
  }

  // Separate from assertGrantable because only consent decides the token's scopes: the authorize redirect looks at the
  // request before the consent page has added any.
  assertGrantsMcpAccess(): void {
    if (!this.recognized.length) {
      throw new RuleViolationError({
        message: `The Infisical MCP server needs at least one scope. Request ${OauthScope.SecretsDescribe}, ${OauthScope.SecretsRead} or ${OauthScope.SecretsWrite} for Secrets Management, or ${OauthScope.CertificateManagerRead}, alone or with ${OauthScope.CertificateManagerWrite}, for Certificate Manager.`
      });
    }
  }

  describe(): { scope: OauthScope; description: string }[] {
    return this.recognized.map((scope) => ({ scope, description: SCOPE_CATALOG[scope].description }));
  }
}
