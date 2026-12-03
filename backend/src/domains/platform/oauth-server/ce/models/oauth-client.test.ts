import { randomUUID } from "node:crypto";

import { beforeAll, describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { crypto } from "@app/lib/crypto/cryptography";
import { OauthGrantType } from "@app/services/oauth-client/oauth-client-types";

import { OauthClient, TOauthClientRecord, TRegisterOauthClientInput } from "./oauth-client";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

const REDIRECT_GRANTS = [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken];

const registration = (overrides: Partial<TRegisterOauthClientInput> = {}): TRegisterOauthClientInput => ({
  orgId: randomUUID(),
  name: "Acme Agent",
  grantTypes: REDIRECT_GRANTS,
  redirectUris: ["https://app.example.com/callback"],
  requirePkce: true,
  clientSecretHash: "hash-1",
  clientSecretPrefix: "ab12",
  ...overrides
});

const exchangeRegistration = (overrides: Partial<TRegisterOauthClientInput> = {}) =>
  registration({
    grantTypes: [OauthGrantType.TokenExchange],
    redirectUris: [],
    requirePkce: undefined,
    tokenExchangeAudience: "api://mcp",
    tokenExchangeIdpSatisfiesMfa: true,
    ...overrides
  });

const stored = (overrides: Partial<TOauthClientRecord> = {}) =>
  OauthClient.restore({
    id: randomUUID(),
    orgId: randomUUID(),
    name: "Acme Agent",
    description: null,
    clientId: "oauth_client_stored",
    clientSecretHash: "hash-1",
    clientSecretPrefix: "ab12",
    redirectUris: ["https://app.example.com/callback"],
    requirePkce: false,
    grantTypes: REDIRECT_GRANTS,
    tokenExchangeAudience: null,
    tokenExchangeIdpSatisfiesMfa: false,
    accessTokenTTL: 86400,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides
  });

const storedExchange = (overrides: Partial<TOauthClientRecord> = {}) =>
  stored({
    grantTypes: [OauthGrantType.TokenExchange],
    redirectUris: [],
    tokenExchangeAudience: "api://mcp",
    tokenExchangeIdpSatisfiesMfa: true,
    ...overrides
  });

describe("OauthClient.register", () => {
  test("should register a redirect-flow client with the defaults an admin did not set", () => {
    // Setup
    const input = registration({ requirePkce: undefined, description: undefined });

    // Action
    const client = OauthClient.register(input);

    // Assert
    expect(client.toJSON()).toMatchObject({
      orgId: input.orgId,
      name: "Acme Agent",
      description: null,
      clientSecretHash: "hash-1",
      clientSecretPrefix: "ab12",
      redirectUris: ["https://app.example.com/callback"],
      requirePkce: false,
      grantTypes: REDIRECT_GRANTS,
      tokenExchangeAudience: null,
      tokenExchangeIdpSatisfiesMfa: false,
      accessTokenTTL: 86400
    });
    expect(client.clientId).toMatch(/^oauth_client_[0-9a-f]{32}$/);
  });

  test("should register a token exchange client with its audience and MFA declaration", () => {
    // Action
    const client = OauthClient.register(exchangeRegistration({ accessTokenTTL: 600 }));

    // Assert
    expect(client.toJSON()).toMatchObject({
      grantTypes: [OauthGrantType.TokenExchange],
      redirectUris: [],
      requirePkce: false,
      tokenExchangeAudience: "api://mcp",
      tokenExchangeIdpSatisfiesMfa: true,
      accessTokenTTL: 600
    });
    expect(client.usesTokenExchange).toBe(true);
  });

  test("should give every client its own ID and client ID", () => {
    // Action
    const [first, second] = [OauthClient.register(registration()), OauthClient.register(registration())];

    // Assert
    expect(first.id).not.toBe(second.id);
    expect(first.clientId).not.toBe(second.clientId);
  });

  test.each([
    [
      "an empty grant type list",
      { grantTypes: [], redirectUris: [] },
      "At least one grant type must be enabled for an application."
    ],
    [
      "token exchange with the authorization code grant",
      { grantTypes: [OauthGrantType.TokenExchange, OauthGrantType.AuthorizationCode], tokenExchangeAudience: "a" },
      `The '${OauthGrantType.TokenExchange}' grant cannot be combined with the '${OauthGrantType.AuthorizationCode}' grant. An application uses one or the other. Register a second application if you need both flows.`
    ],
    [
      "refresh_token without authorization_code",
      { grantTypes: [OauthGrantType.RefreshToken], redirectUris: [], requirePkce: undefined },
      `The '${OauthGrantType.RefreshToken}' grant requires the '${OauthGrantType.AuthorizationCode}' grant, because refresh tokens are only issued by the authorization code flow.`
    ],
    [
      "authorization_code with no redirect URI",
      { redirectUris: [] },
      `At least one redirect URI is required for the '${OauthGrantType.AuthorizationCode}' grant.`
    ],
    [
      "redirect URIs without a redirect-based grant",
      { ...exchangeRegistration(), redirectUris: ["https://app.example.com/callback"] },
      `Redirect URIs only apply to the '${OauthGrantType.AuthorizationCode}' grant. Enable that grant or remove the redirect URIs.`
    ],
    [
      "PKCE without a redirect-based grant",
      { ...exchangeRegistration(), requirePkce: true },
      `PKCE only applies to the '${OauthGrantType.AuthorizationCode}' grant. Enable that grant or turn off the PKCE requirement.`
    ],
    [
      "token exchange with no audience",
      { ...exchangeRegistration(), tokenExchangeAudience: undefined },
      `A token exchange audience is required for the '${OauthGrantType.TokenExchange}' grant. Set it to the audience your identity provider puts in tokens it issues for this application.`
    ],
    [
      "token exchange with a whitespace-only audience",
      { ...exchangeRegistration(), tokenExchangeAudience: "   " },
      `A token exchange audience is required for the '${OauthGrantType.TokenExchange}' grant. Set it to the audience your identity provider puts in tokens it issues for this application.`
    ],
    [
      "an audience without the token exchange grant",
      { tokenExchangeAudience: "api://mcp" },
      `The token exchange audience only applies to the '${OauthGrantType.TokenExchange}' grant. Enable that grant or remove the audience.`
    ],
    [
      "an MFA declaration without the token exchange grant",
      { tokenExchangeIdpSatisfiesMfa: true },
      `The identity provider MFA declaration only applies to the '${OauthGrantType.TokenExchange}' grant. Enable that grant or turn the declaration off.`
    ]
  ])("should refuse %s", (_case, overrides: Partial<TRegisterOauthClientInput>, message) => {
    // Action
    const register = () => OauthClient.register(registration(overrides));

    // Assert
    expect(register).toThrow(RuleViolationError);
    expect(register).toThrow(message);
  });
});

describe("OauthClient.reconfigure", () => {
  test("should change only what is supplied", () => {
    // Setup
    const client = stored({ description: "old", requirePkce: true });

    // Action
    const { withdrewTokenExchangeTrust } = client.reconfigure({ name: "Renamed", accessTokenTTL: 3600 });

    // Assert
    expect(client.toJSON()).toMatchObject({
      name: "Renamed",
      description: "old",
      accessTokenTTL: 3600,
      redirectUris: ["https://app.example.com/callback"],
      requirePkce: true,
      grantTypes: REDIRECT_GRANTS
    });
    expect(withdrewTokenExchangeTrust).toBe(false);
  });

  test("should clear the description when told to", () => {
    // Setup
    const client = stored({ description: "old" });

    // Action
    client.reconfigure({ description: null });

    // Assert
    expect(client.description).toBeNull();
  });

  test("should drop the redirect URIs and PKCE when the client becomes a token exchange client", () => {
    // Setup
    const client = stored({ requirePkce: true });

    // Action
    client.reconfigure({
      grantTypes: [OauthGrantType.TokenExchange],
      redirectUris: [],
      requirePkce: false,
      tokenExchangeAudience: "api://mcp"
    });

    // Assert
    expect(client.toJSON()).toMatchObject({
      grantTypes: [OauthGrantType.TokenExchange],
      redirectUris: [],
      requirePkce: false,
      tokenExchangeAudience: "api://mcp"
    });
  });

  test("should drop the audience and MFA declaration when token exchange is turned off, even with them stored", () => {
    // Setup
    const client = storedExchange();

    // Action
    client.reconfigure({ grantTypes: REDIRECT_GRANTS, redirectUris: ["https://app.example.com/callback"] });

    // Assert
    expect(client.toJSON()).toMatchObject({
      grantTypes: REDIRECT_GRANTS,
      tokenExchangeAudience: null,
      tokenExchangeIdpSatisfiesMfa: false
    });
  });

  test("should change a token exchange client's audience without supplying the grants again", () => {
    // Setup
    const client = storedExchange();

    // Action
    client.reconfigure({ tokenExchangeAudience: "api://mcp-prod" });

    // Assert
    expect(client.tokenExchangeAudience).toBe("api://mcp-prod");
    expect(client.tokenExchangeIdpSatisfiesMfa).toBe(true);
  });

  test.each([
    ["the grant is removed", { grantTypes: REDIRECT_GRANTS, redirectUris: ["https://app.example.com/callback"] }],
    ["the audience is narrowed", { tokenExchangeAudience: "api://mcp-prod" }],
    ["the identity provider MFA declaration is turned off", { tokenExchangeIdpSatisfiesMfa: false }]
  ])("should report federation trust withdrawn when %s", (_case, change) => {
    // Setup
    const client = storedExchange();

    // Action
    const { withdrewTokenExchangeTrust } = client.reconfigure(change);

    // Assert
    expect(withdrewTokenExchangeTrust).toBe(true);
  });

  test("should not report federation trust withdrawn when the MFA declaration is turned on", () => {
    // Setup
    const client = storedExchange({ tokenExchangeIdpSatisfiesMfa: false });

    // Action
    const { withdrewTokenExchangeTrust } = client.reconfigure({ tokenExchangeIdpSatisfiesMfa: true });

    // Assert
    expect(withdrewTokenExchangeTrust).toBe(false);
  });

  test("should not report federation trust withdrawn for a client that never held it", () => {
    // Setup
    const client = stored();

    // Action
    const { withdrewTokenExchangeTrust } = client.reconfigure({
      grantTypes: [OauthGrantType.TokenExchange],
      redirectUris: [],
      tokenExchangeAudience: "api://mcp"
    });

    // Assert
    expect(withdrewTokenExchangeTrust).toBe(false);
  });

  test("should refuse an invalid configuration and leave the client as it was", () => {
    // Setup
    const client = storedExchange();
    const before = client.toJSON();

    // Action
    const change = () => client.reconfigure({ name: "Renamed", tokenExchangeAudience: null });

    // Assert
    expect(change).toThrow(RuleViolationError);
    expect(change).toThrow("A token exchange audience is required");
    expect(client.toJSON()).toEqual(before);
  });
});

describe("OauthClient.touchesTokenExchangeTrust", () => {
  test.each([
    ["the grants are supplied", { grantTypes: [OauthGrantType.TokenExchange] }, true],
    ["the audience is supplied", { tokenExchangeAudience: "api://mcp-prod" }, true],
    ["the MFA declaration is supplied", { tokenExchangeIdpSatisfiesMfa: false }, true],
    ["only the name is supplied", { name: "Renamed" }, false]
  ])("should answer for a token exchange client when %s", (_case, change, expected) => {
    // Setup
    const client = storedExchange();

    // Assert
    expect(client.touchesTokenExchangeTrust(change)).toBe(expected);
  });

  test("should answer no for a redirect-flow client that stays one", () => {
    // Setup
    const client = stored();

    // Assert
    expect(client.touchesTokenExchangeTrust({ name: "Renamed", redirectUris: ["https://a.example.com/cb"] })).toBe(
      false
    );
  });

  test("should answer yes for a redirect-flow client being made a token exchange client", () => {
    // Setup
    const client = stored();

    // Assert
    expect(client.touchesTokenExchangeTrust({ grantTypes: [OauthGrantType.TokenExchange] })).toBe(true);
  });
});

describe("OauthClient.hasLostAuthority", () => {
  test("should report no loss when the client is untouched", () => {
    // Setup
    const authenticated = storedExchange();

    // Assert
    expect(
      authenticated.hasLostAuthority(OauthClient.restore(authenticated.toJSON()), OauthGrantType.TokenExchange)
    ).toBe(false);
  });

  test("should report a loss when the client was deleted", () => {
    expect(storedExchange().hasLostAuthority(null, OauthGrantType.TokenExchange)).toBe(true);
  });

  test("should report a loss when the secret was rotated", () => {
    // Setup
    const authenticated = storedExchange();
    const current = OauthClient.restore(authenticated.toJSON());
    current.rotateSecret({ clientSecretHash: "hash-2", clientSecretPrefix: "cd34" });

    // Assert
    expect(authenticated.hasLostAuthority(current, OauthGrantType.TokenExchange)).toBe(true);
  });

  test("should report a loss when the grant was withdrawn", () => {
    // Setup
    const authenticated = storedExchange();
    const current = stored({ clientSecretHash: authenticated.toJSON().clientSecretHash });

    // Assert
    expect(authenticated.hasLostAuthority(current, OauthGrantType.TokenExchange)).toBe(true);
  });

  test("should report no loss when an unrelated grant was added", () => {
    // Setup
    const authenticated = stored({ grantTypes: [OauthGrantType.AuthorizationCode] });
    const current = stored({ grantTypes: REDIRECT_GRANTS });

    // Assert
    expect(authenticated.hasLostAuthority(current, OauthGrantType.AuthorizationCode)).toBe(false);
  });

  test("should report a loss when the token exchange audience was narrowed", () => {
    // Setup
    const authenticated = storedExchange();
    const current = storedExchange({ tokenExchangeAudience: "api://mcp-prod" });

    // Assert
    expect(authenticated.hasLostAuthority(current, OauthGrantType.TokenExchange)).toBe(true);
  });

  test("should report a loss when the IdP MFA declaration was withdrawn", () => {
    // Setup
    const authenticated = storedExchange();
    const current = storedExchange({ tokenExchangeIdpSatisfiesMfa: false });

    // Assert
    expect(authenticated.hasLostAuthority(current, OauthGrantType.TokenExchange)).toBe(true);
  });

  test("should ignore the token exchange fields for other grants", () => {
    // Setup
    const authenticated = stored({ tokenExchangeAudience: "api://old" });
    const current = stored({ tokenExchangeAudience: "api://new", tokenExchangeIdpSatisfiesMfa: true });

    // Assert
    expect(authenticated.hasLostAuthority(current, OauthGrantType.AuthorizationCode)).toBe(false);
  });
});

describe("OauthClient secret", () => {
  test("should verify the secret it was registered with and no other", async () => {
    // Setup
    const clientSecretHash = await crypto.hashing().createHash("the-secret", 4);
    const client = OauthClient.register(registration({ clientSecretHash }));

    // Action
    const results = [await client.verifySecret("the-secret"), await client.verifySecret("another")];

    // Assert
    expect(results).toEqual([true, false]);
  });

  test("should verify the new secret and refuse the old one after a rotation", async () => {
    // Setup
    const client = OauthClient.register(
      registration({ clientSecretHash: await crypto.hashing().createHash("old-secret", 4) })
    );

    // Action
    client.rotateSecret({
      clientSecretHash: await crypto.hashing().createHash("new-secret", 4),
      clientSecretPrefix: "new-"
    });

    // Assert
    expect(await client.verifySecret("new-secret")).toBe(true);
    expect(await client.verifySecret("old-secret")).toBe(false);
    expect(client.toJSON().clientSecretPrefix).toBe("new-");
  });

  test("should leave the hash out of what leaves the domain", () => {
    // Setup
    const client = stored();

    // Action
    const view = client.toSanitizedJSON();

    // Assert
    expect(view).not.toHaveProperty("clientSecretHash");
    expect(view).toMatchObject({ clientId: "oauth_client_stored", clientSecretPrefix: "ab12" });
  });
});

describe("OauthClient.assertAccessTokenTtlWithin", () => {
  test("should accept a lifetime within the limit, and none at all", () => {
    expect(() => OauthClient.assertAccessTokenTtlWithin(3600, 3600)).not.toThrow();
    expect(() => OauthClient.assertAccessTokenTtlWithin(undefined, 3600)).not.toThrow();
  });

  test("should refuse a lifetime above the limit", () => {
    // Action
    const assert = () => OauthClient.assertAccessTokenTtlWithin(3601, 3600);

    // Assert
    expect(assert).toThrow(RuleViolationError);
    expect(assert).toThrow("The access token lifetime cannot exceed 3600 seconds.");
  });
});

describe("OauthClient.restore", () => {
  test("should read the booleans and numbers a database row may hold as other types", () => {
    // Action
    const client = stored({
      requirePkce: 1 as unknown as boolean,
      accessTokenTTL: "600" as unknown as number
    });

    // Assert
    expect(client.requirePkce).toBe(true);
    expect(client.accessTokenTTL).toBe(600);
  });

  test("should round-trip through toJSON without sharing arrays with the model", () => {
    // Setup
    const client = stored();

    // Action
    const record = client.toJSON();
    record.redirectUris.push("https://evil.example.com");
    record.grantTypes.push(OauthGrantType.TokenExchange);

    // Assert
    expect(client.redirectUris).toEqual(["https://app.example.com/callback"]);
    expect(client.grantTypes).toEqual(REDIRECT_GRANTS);
  });
});
