import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import {
  DEFAULT_OAUTH_GRANT_TYPES,
  OauthGrantType,
  PUBLIC_OAUTH_CLIENT_ACCESS_TOKEN_TTL_SECONDS
} from "@app/services/oauth-client/oauth-client-types";

import { AuthorizationClient } from "./authorization-client";
import { OauthClient } from "./oauth-client";
import { OauthGrantRefusalCode, OauthGrantRefusedError } from "./oauth-grant-refused-error";
import { PublicOauthClient } from "./public-oauth-client";

const MCP_RESOURCE = "https://app.example.com/api/mcp";
const CALLBACK = "https://app.example.com/callback";

const registered = (overrides: Partial<Parameters<typeof OauthClient.restore>[0]> = {}) =>
  OauthClient.restore({
    id: randomUUID(),
    orgId: randomUUID(),
    name: "Acme Agent",
    description: null,
    clientId: "oauth_client_stored",
    clientSecretHash: "hash",
    clientSecretPrefix: "ab12",
    redirectUris: [CALLBACK],
    requirePkce: false,
    grantTypes: [OauthGrantType.AuthorizationCode],
    tokenExchangeAudience: null,
    tokenExchangeIdpSatisfiesMfa: false,
    accessTokenTTL: 86400,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides
  });

const publicClient = () =>
  PublicOauthClient.fromMetadataDocument({
    clientId: "https://claude.ai/oauth/mcp-client.json",
    name: "Claude",
    redirectUris: [CALLBACK]
  });

describe.each([
  ["a registered client", registered],
  ["a public client", publicClient]
])("AuthorizationClient of %s", (_kind, build: () => AuthorizationClient) => {
  test("should refuse a grant it is not registered for as an unauthorized client", () => {
    // Setup
    const client = build();

    // Action
    const refusal = (() => {
      try {
        client.assertGrantEnabled(OauthGrantType.TokenExchange);
        return undefined;
      } catch (error) {
        return error;
      }
    })();

    // Assert
    expect(refusal).toBeInstanceOf(OauthGrantRefusedError);
    expect(refusal).toMatchObject({
      code: OauthGrantRefusalCode.UnauthorizedClient,
      message: `This application is not registered for the '${OauthGrantType.TokenExchange}' grant type.`
    });
  });

  test("should accept a grant it is registered for", () => {
    // Setup
    const client = build();

    // Assert
    expect(() => client.assertGrantEnabled(OauthGrantType.AuthorizationCode)).not.toThrow();
  });

  test("should accept a registered redirect URI and refuse another", () => {
    // Setup
    const client = build();

    // Assert
    expect(() => client.assertRedirectUriRegistered(CALLBACK)).not.toThrow();
    expect(() => client.assertRedirectUriRegistered("https://evil.example.com/callback")).toThrow(RuleViolationError);
    expect(() => client.assertRedirectUriRegistered("https://evil.example.com/callback")).toThrow(
      "Redirect URI is not registered for this OAuth client"
    );
  });

  test("should tag its sessions with its client ID", () => {
    // Setup
    const client = build();

    // Assert
    expect(client.sessionUserAgent).toBe(`Infisical OAuth - ${client.clientId}`);
  });
});

describe("AuthorizationClient.MAX_CLIENT_ID_LENGTH", () => {
  test("should leave the longest client ID's session label within the 255 characters the column holds", () => {
    // Setup
    const client = registered({ clientId: "x".repeat(AuthorizationClient.MAX_CLIENT_ID_LENGTH) });

    // Assert
    expect(client.sessionUserAgent).toHaveLength(255);
  });
});

describe("AuthorizationClient.assertCodeChallengeSupplied", () => {
  test("should refuse a missing challenge from a client that requires PKCE", () => {
    // Setup
    const client = registered({ requirePkce: true });

    // Action
    const assert = () => client.assertCodeChallengeSupplied(undefined);

    // Assert
    expect(assert).toThrow(RuleViolationError);
    expect(assert).toThrow("This OAuth client requires PKCE (code_challenge is missing)");
  });

  test("should accept a challenge, and a missing one from a client that does not require PKCE", () => {
    expect(() => registered({ requirePkce: true }).assertCodeChallengeSupplied("challenge")).not.toThrow();
    expect(() => registered({ requirePkce: false }).assertCodeChallengeSupplied(undefined)).not.toThrow();
  });

  test("should always require it of a public client", () => {
    expect(() => publicClient().assertCodeChallengeSupplied(undefined)).toThrow(
      "This OAuth client requires PKCE (code_challenge is missing)"
    );
  });
});

describe("AuthorizationClient.boundResourceFor", () => {
  test("should bind a request naming the MCP server, with or without a trailing slash", () => {
    // Setup
    const client = registered();

    // Assert
    expect(client.boundResourceFor(MCP_RESOURCE, () => MCP_RESOURCE)).toBe(MCP_RESOURCE);
    expect(client.boundResourceFor(`${MCP_RESOURCE}/`, () => MCP_RESOURCE)).toBe(MCP_RESOURCE);
  });

  test("should bind a registered client that names no resource to none, without needing the MCP URL", () => {
    // Setup
    const client = registered();
    const mcpResource = vi.fn(() => MCP_RESOURCE);

    // Action
    const bound = client.boundResourceFor(undefined, mcpResource);

    // Assert
    expect(bound).toBeUndefined();
    expect(mcpResource).not.toHaveBeenCalled();
  });

  test("should refuse a public client that names no resource, telling it which to send", () => {
    // Action
    const bind = () => publicClient().boundResourceFor(undefined, () => MCP_RESOURCE);

    // Assert
    expect(bind).toThrow(RuleViolationError);
    expect(bind).toThrow(
      `This application can only be given access to the Infisical MCP server, and its request does not name it. The application must send 'resource=${MCP_RESOURCE}'.`
    );
  });

  test("should refuse a resource other than the MCP server", () => {
    // Action
    const bind = () => registered().boundResourceFor("https://other.example.com/api", () => MCP_RESOURCE);

    // Assert
    expect(bind).toThrow(
      `Unsupported resource 'https://other.example.com/api'. The only resource tokens can be issued for is '${MCP_RESOURCE}'.`
    );
  });
});

describe("PublicOauthClient", () => {
  test("should hold the fixed configuration every public client has", () => {
    // Setup
    const client = publicClient();

    // Assert
    expect(client.orgId).toBeNull();
    expect(client.description).toBeNull();
    expect(client.requirePkce).toBe(true);
    expect(client.grantTypes).toEqual([...DEFAULT_OAUTH_GRANT_TYPES]);
    expect(client.issuesRefreshTokens).toBe(true);
    expect(client.accessTokenTTL).toBe(PUBLIC_OAUTH_CLIENT_ACCESS_TOKEN_TTL_SECONDS);
  });
});
