import { RuleViolationError } from "@app/domains/lib/errors";
import { MCP_ENDPOINT_PATH, MCP_RESOURCE_METADATA_PATH, MCP_SERVER_URL_METADATA_PATH } from "@app/lib/auth/oauth";
import { removeTrailingSlash } from "@app/lib/fn";

// Where this instance's authorization server and MCP endpoint are reached. Building any of them needs SITE_URL, which
// only a request that reaches this far has to have set, so each refuses when it is missing rather than at boot.
export class OauthServerUrls {
  constructor(private readonly config: { siteUrl?: string; mcpServerUrl?: string }) {}

  // The authorization server's issuer, which RFC 8414 metadata clients read names, and the base of its endpoints.
  get issuer(): string {
    return `${this.siteUrl}/api/v1/oauth`;
  }

  // The MCP endpoint's URL new clients are given, and a resource (RFC 8707) a token can be bound to. Its own server URL
  // when one is set, since a deployment may serve the endpoint elsewhere; SITE_URL is still required, for the metadata.
  get mcpResource(): string {
    const { siteMcpResource } = this;
    return this.config.mcpServerUrl ?? siteMcpResource;
  }

  // The endpoint on SITE_URL. It stays a valid resource when an MCP server URL is set, so that clients connected
  // before it was set keep working.
  get siteMcpResource(): string {
    return `${this.siteUrl}${MCP_ENDPOINT_PATH}`;
  }

  isMcpResource(resource: string): boolean {
    const normalized = removeTrailingSlash(resource);
    return normalized === this.mcpResource || normalized === this.siteMcpResource;
  }

  // The protected resource metadata (RFC 9728) a 401 points to. A client refuses metadata naming a host other than the
  // one it connected to, so a request on SITE_URL's host is pointed to the document for SITE_URL/api/mcp, and one on any
  // other host to the document for the MCP server URL. When that URL is on SITE_URL's host too, its proxy already
  // rewrote the path to /api/mcp, so the two look the same here and the MCP server URL is always chosen. The Host header
  // only chooses between two addresses of this one server, so a forged one gains nothing. Both documents stay on
  // SITE_URL, because clients find them through this header.
  mcpResourceMetadataFor(requestHost: string): string {
    const { siteUrl } = this;
    const { mcpServerUrl } = this.config;
    const siteHost = new URL(siteUrl).host;
    const isServerUrlRequest = mcpServerUrl
      ? requestHost !== siteHost || new URL(mcpServerUrl).host === siteHost
      : false;
    return `${siteUrl}${MCP_RESOURCE_METADATA_PATH}${isServerUrlRequest ? MCP_SERVER_URL_METADATA_PATH : MCP_ENDPOINT_PATH}`;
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
