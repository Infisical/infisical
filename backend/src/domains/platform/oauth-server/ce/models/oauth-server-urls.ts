import { RuleViolationError } from "@app/domains/lib/errors";
import {
  canonicalizeOauthResourceUrl,
  MCP_ENDPOINT_PATH,
  MCP_RESOURCE_METADATA_PATH,
  MCP_SERVER_URL_METADATA_PATH
} from "@app/lib/auth/oauth";
import { removeTrailingSlash } from "@app/lib/fn";

// Where this instance's authorization server and MCP endpoint are reached. Building any of them needs SITE_URL, which
// only a request that reaches this far has to have set, so each refuses when it is missing rather than at boot.
export class OauthServerUrls {
  private constructor(
    private readonly configuredSiteUrl: string | undefined,
    private readonly mcpServerUrl: string | undefined
  ) {}

  static fromConfig({ siteUrl, mcpServerUrl }: { siteUrl?: string; mcpServerUrl?: string }): OauthServerUrls {
    return new OauthServerUrls(siteUrl, mcpServerUrl);
  }

  // The issuer RFC 8414 metadata names, and the base of the endpoints.
  get issuer(): string {
    return `${this.siteUrl}/api/v1/oauth`;
  }

  // The MCP endpoint's URL new clients are given, and a resource (RFC 8707) a token can be bound to. Its own server URL
  // when one is set, since a deployment may serve the endpoint elsewhere; SITE_URL is still required, for the metadata.
  get mcpResource(): string {
    const { siteMcpResource } = this;
    return this.mcpServerUrl ?? siteMcpResource;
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

  // Whether a token's `aud` is the MCP endpoint in any spelling of either address, so everything else can be told apart
  // as a product's resource. False without SITE_URL, when nothing can be told apart.
  isAnySpellingOfMcpResource(resource: string): boolean {
    if (!this.configuredSiteUrl) return false;
    if (this.isMcpResource(resource)) return true;
    const canonical = canonicalizeOauthResourceUrl(resource);
    return (
      canonical !== null &&
      [this.mcpResource, this.siteMcpResource].some((address) => canonical === canonicalizeOauthResourceUrl(address))
    );
  }

  // The RFC 9728 metadata a 401 points to. Clients refuse metadata naming another host than the one they connected to,
  // so SITE_URL's host gets the SITE_URL/api/mcp document and any other host the MCP server URL's. If that URL is on
  // SITE_URL's host too, the proxy already rewrote the path, so the MCP server URL always wins. A forged Host header
  // only picks between two addresses of this server. Both documents stay on SITE_URL, since clients find them via this
  // header.
  mcpResourceMetadataFor(requestHost: string): string {
    const { siteUrl, mcpServerUrl } = this;
    const siteHost = new URL(siteUrl).host;
    const isServerUrlRequest = mcpServerUrl
      ? requestHost !== siteHost || new URL(mcpServerUrl).host === siteHost
      : false;
    return `${siteUrl}${MCP_RESOURCE_METADATA_PATH}${isServerUrlRequest ? MCP_SERVER_URL_METADATA_PATH : MCP_ENDPOINT_PATH}`;
  }

  private get siteUrl(): string {
    if (!this.configuredSiteUrl) {
      throw new RuleViolationError({
        message:
          "The Infisical MCP server is unavailable because SITE_URL is not set. Set it to this instance's public URL."
      });
    }
    return this.configuredSiteUrl;
  }
}
