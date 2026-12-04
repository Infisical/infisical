import { TOauthProviderResource } from "./oauth-client-types";

export type TOauthResourceRefreshCheck = { refused: false } | { refused: true; reason: string };

// A product that serves its own resource (RFC 8707) through Infisical's OAuth server. Core never knows what the resource
// is: it sends the browser to the product's consent page and asks the product before each refresh.
export type TOauthResourceProvider = {
  // Where /authorize sends the browser for a resource that isn't Infisical's own MCP server. The URL isn't looked up
  // first, so the redirect can't tell anyone which URLs belong to a customer.
  consentPath: `/${string}`;
  // A refusal ends the sign-in; a thrown error fails only this refresh, so a database blip never signs anyone out.
  checkRefresh: (args: {
    resourceUrl: string;
    orgId: string;
    userId: string;
    tokenSessionId: string;
  }) => Promise<TOauthResourceRefreshCheck>;
};

// Filled in by reference after the products' services are built, like approvalResources.
export type TOauthResourceProviderRegistry = Partial<Record<TOauthProviderResource, TOauthResourceProvider>>;
