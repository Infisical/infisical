import { OauthGrantType } from "@app/services/oauth-client/oauth-client-types";

import { PublicOauthClient } from "./public-oauth-client";

describe("PublicOauthClient.isMetadataDocumentUrl", () => {
  test("should accept an https URL with a path", () => {
    expect(PublicOauthClient.isMetadataDocumentUrl("https://claude.ai/oauth/mcp-client.json")).toBe(true);
  });

  test.each([
    ["a generated client ID", "oauth_client_0123456789abcdef"],
    ["plain http", "http://claude.ai/oauth/mcp-client.json"],
    ["a bare origin", "https://claude.ai/"]
  ])("should refuse %s", (_case, clientId) => {
    expect(PublicOauthClient.isMetadataDocumentUrl(clientId)).toBe(false);
  });
});

describe("PublicOauthClient", () => {
  test("should be named and addressed by its metadata document", () => {
    // Action
    const client = PublicOauthClient.fromMetadataDocument({
      clientId: "https://claude.ai/oauth/mcp-client.json",
      name: "Claude",
      redirectUris: ["https://claude.ai/api/mcp/auth_callback"]
    });

    // Assert
    expect(client.name).toBe("Claude");
    expect(client.host).toBe("claude.ai");
    expect(client.toJSON()).toEqual({
      clientId: "https://claude.ai/oauth/mcp-client.json",
      name: "Claude",
      redirectUris: ["https://claude.ai/api/mcp/auth_callback"]
    });
  });

  test("should be known by its client ID alone at the token endpoint, with the same grants", () => {
    // Action
    const client = PublicOauthClient.forTokenRequest("https://claude.ai/oauth/mcp-client.json");

    // Assert
    expect(client.clientId).toBe("https://claude.ai/oauth/mcp-client.json");
    expect(client.isGrantEnabled(OauthGrantType.AuthorizationCode)).toBe(true);
    expect(client.isGrantEnabled(OauthGrantType.TokenExchange)).toBe(false);
    expect(client.requirePkce).toBe(true);
  });
});
