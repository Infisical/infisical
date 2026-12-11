import { RuleViolationError } from "@app/domains/lib/errors";

import { OauthServerUrls } from "./oauth-server-urls";

describe("OauthServerUrls", () => {
  test("should build every URL on SITE_URL, with SITE_URL/api/mcp the only MCP address", () => {
    // Setup
    const urls = OauthServerUrls.fromConfig({ siteUrl: "https://app.example.com" });

    // Assert
    expect(urls.issuer).toBe("https://app.example.com/api/v1/oauth");
    expect(urls.mcpResource).toBe("https://app.example.com/api/mcp");
    expect(urls.isMcpResource("https://app.example.com/api/mcp/")).toBe(true);
    expect(urls.isMcpResource("https://mcp.example.com/mcp")).toBe(false);
    expect(urls.mcpResourceMetadataFor("internal-host:8080")).toBe(
      "https://app.example.com/.well-known/oauth-protected-resource/api/mcp"
    );
  });

  test("should give new clients the MCP server URL and keep SITE_URL/api/mcp valid for clients already connected", () => {
    // Setup
    const urls = OauthServerUrls.fromConfig({
      siteUrl: "https://app.example.com",
      mcpServerUrl: "https://mcp.example.com/mcp"
    });

    // Assert
    expect(urls.mcpResource).toBe("https://mcp.example.com/mcp");
    expect(urls.siteMcpResource).toBe("https://app.example.com/api/mcp");
    expect(urls.isMcpResource("https://mcp.example.com/mcp")).toBe(true);
    expect(urls.isMcpResource("https://app.example.com/api/mcp")).toBe(true);
    expect(urls.isMcpResource("https://app.example.com/mcp")).toBe(false);
  });

  test("should point a 401 to the metadata for the address on the host the client connected to", () => {
    // Setup
    const urls = OauthServerUrls.fromConfig({
      siteUrl: "https://app.example.com",
      mcpServerUrl: "https://mcp.example.com/mcp"
    });

    // Assert
    expect(urls.mcpResourceMetadataFor("app.example.com")).toBe(
      "https://app.example.com/.well-known/oauth-protected-resource/api/mcp"
    );
    expect(urls.mcpResourceMetadataFor("mcp.example.com")).toBe(
      "https://app.example.com/.well-known/oauth-protected-resource/mcp"
    );
  });

  test("should point a 401 to the metadata for the MCP server URL when it is on SITE_URL's host", () => {
    // Setup
    const urls = OauthServerUrls.fromConfig({
      siteUrl: "https://app.example.com",
      mcpServerUrl: "https://app.example.com/mcp"
    });

    // Assert
    expect(urls.mcpResourceMetadataFor("app.example.com")).toBe(
      "https://app.example.com/.well-known/oauth-protected-resource/mcp"
    );
  });

  test("should refuse every URL when SITE_URL is not set, even with an MCP server URL", () => {
    // Setup
    const urls = OauthServerUrls.fromConfig({ mcpServerUrl: "https://mcp.example.com/mcp" });

    // Action
    const read = (url: "issuer" | "mcpResource" | "siteMcpResource") => () => urls[url];

    // Assert
    expect(read("issuer")).toThrow(RuleViolationError);
    expect(read("mcpResource")).toThrow(
      "The Infisical MCP server is unavailable because SITE_URL is not set. Set it to this instance's public URL."
    );
    expect(read("siteMcpResource")).toThrow(RuleViolationError);
    expect(() => urls.mcpResourceMetadataFor("app.example.com")).toThrow(RuleViolationError);
  });
});
