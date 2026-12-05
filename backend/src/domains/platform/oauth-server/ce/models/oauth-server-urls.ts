import { RuleViolationError } from "@app/domains/lib/errors";
import { MCP_ENDPOINT_PATH } from "@app/lib/auth/oauth";

// Where this instance's authorization server and MCP endpoint are reached. Building any of them needs SITE_URL, which
// only a request that reaches this far has to have set, so each refuses when it is missing rather than at boot.
export class OauthServerUrls {
  constructor(private readonly config: { siteUrl?: string; mcpServerUrl?: string }) {}

  // The authorization server's issuer, which RFC 8414 metadata clients read names, and the base of its endpoints.
  get issuer(): string {
    return `${this.siteUrl}/api/v1/oauth`;
  }

  // The MCP endpoint's URL, and the only resource (RFC 8707) a token can be bound to. Its own server URL when one is
  // set, since a deployment may serve the endpoint elsewhere; SITE_URL is still required, for the metadata.
  get mcpResource(): string {
    const { siteUrl } = this;
    return this.config.mcpServerUrl ?? `${siteUrl}${MCP_ENDPOINT_PATH}`;
  }

  // The protected resource metadata (RFC 9728) stays on SITE_URL, because clients find it through the WWW-Authenticate
  // header the endpoint sends.
  get mcpResourceMetadata(): string {
    return `${this.siteUrl}/.well-known/oauth-protected-resource${MCP_ENDPOINT_PATH}`;
  }

  private get siteUrl(): string {
    if (!this.config.siteUrl) {
      throw new RuleViolationError({
        message:
          "The Infisical MCP server is unavailable because SITE_URL is not set. Set it to this instance's public URL."
      });
    }
    return this.config.siteUrl;
  }
}
