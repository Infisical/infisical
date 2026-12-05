import { RuleViolationError } from "@app/domains/lib/errors";

import { OauthServerUrls } from "./oauth-server-urls";

describe("OauthServerUrls", () => {
  test("should build every URL on SITE_URL", () => {
    // Setup
    const urls = new OauthServerUrls({ siteUrl: "https://app.example.com" });

    // Action
    const { issuer, mcpResource, mcpResourceMetadata } = urls;

    // Assert
    expect(issuer).toBe("https://app.example.com/api/v1/oauth");
    expect(mcpResource).toBe("https://app.example.com/api/mcp");
    expect(mcpResourceMetadata).toBe("https://app.example.com/.well-known/oauth-protected-resource/api/mcp");
  });

  test("should name the MCP server's own URL as the resource, keeping the metadata on SITE_URL", () => {
    // Setup
    const urls = new OauthServerUrls({
      siteUrl: "https://app.example.com",
      mcpServerUrl: "https://mcp.example.com/mcp"
    });

    // Action
    const { mcpResource, mcpResourceMetadata } = urls;

    // Assert
    expect(mcpResource).toBe("https://mcp.example.com/mcp");
    expect(mcpResourceMetadata).toBe("https://app.example.com/.well-known/oauth-protected-resource/api/mcp");
  });

  test("should refuse every URL when SITE_URL is not set, even with an MCP server URL", () => {
    // Setup
    const urls = new OauthServerUrls({ mcpServerUrl: "https://mcp.example.com/mcp" });

    // Action
    const read = (url: "issuer" | "mcpResource" | "mcpResourceMetadata") => () => urls[url];

    // Assert
    expect(read("issuer")).toThrow(RuleViolationError);
    expect(read("mcpResource")).toThrow(
      "The Infisical MCP server is unavailable because SITE_URL is not set. Set it to this instance's public URL."
    );
    expect(read("mcpResourceMetadata")).toThrow(RuleViolationError);
  });
});
