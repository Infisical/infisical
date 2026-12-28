import { ReadFrom } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TEST_AUTH_SECRET } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { computePkceChallenge, OauthProductResource } from "@app/lib/auth/oauth";
import { crypto } from "@app/lib/crypto/cryptography";

import { OauthAuthorizationResource } from "../../models/oauth-authorization";
import {
  arrangeOauthFlow,
  CODE_VERIFIER,
  decodeToken,
  PUBLIC_CLIENT_ID,
  REDIRECT_URI
} from "../../testing/oauth-flow-fixture";
import { TOauthResourceProvider } from "../dependencies";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

const GATEWAY_RESOURCE = "https://mcp.acme.com/mcp";
const KIND = OauthProductResource.AgentVaultMcp;

type TFlow = Awaited<ReturnType<typeof arrangeOauthFlow>>;

// An Agent Vault MCP gateway's side of the flow: its provider registered, and consent input for the public client.
const arrangeGateway = async (
  options: Parameters<typeof arrangeOauthFlow>[0] = {},
  checkRefresh: TOauthResourceProvider["checkRefresh"] = async () => ({ refused: false })
) => {
  const flow = await arrangeOauthFlow(options);
  const provider = { checkRefresh: vi.fn(checkRefresh) };
  flow.oauthResourceService.registerProvider(KIND, provider);
  const recordSignIn = vi.fn(async () => {});

  const gatewayConsent = (
    overrides: Partial<Parameters<TFlow["oauthResourceService"]["authorizeResourceConsent"]>[0]> = {}
  ) => ({
    clientId: PUBLIC_CLIENT_ID,
    redirectUri: REDIRECT_URI,
    codeChallenge: computePkceChallenge(CODE_VERIFIER),
    codeChallengeMethod: "S256" as const,
    orgId: flow.org.id,
    userId: flow.user.id,
    authMethod: AuthMethod.EMAIL,
    ip: "203.0.113.1",
    kind: KIND,
    resourceUrl: GATEWAY_RESOURCE,
    recordSignIn,
    ...overrides
  });

  const signIn = async () => {
    const result = await flow.oauthResourceService.authorizeResourceConsent(gatewayConsent());
    const tokens = await flow.oauthTokenService.redeemAuthorizationCode({
      clientId: PUBLIC_CLIENT_ID,
      code: flow.codeFrom(result.callbackUrl),
      redirectUri: REDIRECT_URI,
      codeVerifier: CODE_VERIFIER
    });
    return { ...result, tokens };
  };

  const recordedConnections = async () =>
    (
      await flow.oauthAuthorizationStore.findByOrg({
        orgId: flow.org.id,
        resource: OauthAuthorizationResource.Mcp,
        offset: 0,
        limit: 100
      })
    ).authorizations;

  return { ...flow, provider, recordSignIn, gatewayConsent, signIn, recordedConnections };
};

describe("OauthResourceService.getResourceClient", () => {
  test("should describe a public client by the host its metadata came from", async () => {
    // Setup
    const { oauthResourceService } = await arrangeGateway();

    // Action
    const client = await oauthResourceService.getResourceClient({
      clientId: PUBLIC_CLIENT_ID,
      redirectUri: REDIRECT_URI
    });

    // Assert
    expect(client).toEqual({ clientId: PUBLIC_CLIENT_ID, name: "Claude", host: "claude.example.com", orgId: null });
  });

  test("should refuse a redirect URI the client did not register, for the page and for Deny", async () => {
    // Setup
    const { oauthResourceService } = await arrangeGateway();
    const unregistered = { clientId: PUBLIC_CLIENT_ID, redirectUri: "https://evil.example.com/callback" };

    // Action
    const client = oauthResourceService.getResourceClient(unregistered);
    const deny = oauthResourceService.getResourceDenyUrl(unregistered);

    // Assert
    const refusal = new RuleViolationError({ message: "Redirect URI is not registered for this OAuth client" });
    await expect(client).rejects.toThrow(refusal);
    await expect(deny).rejects.toThrow(refusal);
  });

  test("should send access_denied and the state back on Deny, and nothing else", async () => {
    // Setup
    const { oauthResourceService } = await arrangeGateway();

    // Action
    const denyUrl = await oauthResourceService.getResourceDenyUrl({
      clientId: PUBLIC_CLIENT_ID,
      redirectUri: REDIRECT_URI,
      state: "xyz"
    });

    // Assert
    expect(denyUrl).toBe(`${REDIRECT_URI}?error=access_denied&state=xyz`);
  });
});

describe("OauthResourceService.authorizeResourceConsent", () => {
  test("should give the sign-in its own recorded session, hand it to the product, and issue a code for the resource", async () => {
    // Setup
    const { oauthResourceService, oauthAuthorizationStore, recordSignIn, gatewayConsent, recordedConnections, org } =
      await arrangeGateway();

    // Action
    const result = await oauthResourceService.authorizeResourceConsent(gatewayConsent({ state: "xyz" }));

    // Assert
    expect(new URL(result.callbackUrl).searchParams.get("state")).toBe("xyz");
    expect(result).toMatchObject({ clientId: PUBLIC_CLIENT_ID, clientName: "Claude" });
    expect(recordSignIn).toHaveBeenCalledWith({
      tokenSessionId: result.tokenSessionId,
      clientId: PUBLIC_CLIENT_ID,
      clientName: "Claude"
    });
    expect((await oauthAuthorizationStore.findBySessionId(result.tokenSessionId))?.toJSON()).toEqual({
      sessionId: result.tokenSessionId,
      orgId: org.id,
      clientName: "Claude",
      scopes: [],
      resource: OauthAuthorizationResource.AgentVaultMcp
    });
    expect(await recordedConnections()).toEqual([]);
  });

  test("should sign the resource kind and audience into the tokens, whatever the org's MCP switch says", async () => {
    // Setup
    const { signIn, org, user } = await arrangeGateway({ mcpEnabled: false });

    // Action
    const { tokens, tokenSessionId } = await signIn();

    // Assert
    const claims = {
      oauthClientId: PUBLIC_CLIENT_ID,
      userId: user.id,
      organizationId: org.id,
      tokenVersionId: tokenSessionId,
      scopes: [],
      aud: GATEWAY_RESOURCE,
      oauthResourceKind: "agent-vault-mcp"
    };
    expect(decodeToken(tokens.accessToken)).toMatchObject(claims);
    expect(decodeToken(tokens.refreshToken as string)).toMatchObject(claims);
  });

  test("should end the session and issue nothing when the product can't record the sign-in", async () => {
    // Setup
    const { oauthResourceService, oauthAuthorizationStore, sessionStore, gatewayConsent, keyStore } =
      await arrangeGateway();
    let tokenSessionId = "";
    const failed = new Error("The MCP public URL changed");
    const recordSignIn = vi.fn(async (signIn: { tokenSessionId: string }) => {
      tokenSessionId = signIn.tokenSessionId;
      throw failed;
    });
    const setItemWithExpiry = vi.spyOn(keyStore, "setItemWithExpiry");

    // Action
    const result = oauthResourceService.authorizeResourceConsent(gatewayConsent({ recordSignIn }));

    // Assert
    await expect(result).rejects.toThrow(failed);
    expect(sessionStore.findRow(tokenSessionId)).toBeNull();
    expect(await oauthAuthorizationStore.findBySessionId(tokenSessionId)).toBeNull();
    expect(setItemWithExpiry).not.toHaveBeenCalled();
  });

  test.each([
    {
      case: "a request without a PKCE challenge",
      overrides: { codeChallenge: undefined },
      message: "This resource requires PKCE (code_challenge is missing)"
    },
    {
      case: "a resource URL that isn't canonical",
      overrides: { resourceUrl: "https://MCP.acme.com/mcp/" },
      message: "The resource URL is not in canonical form."
    }
  ])("should refuse $case before anything is written", async ({ overrides, message }) => {
    // Setup
    const { oauthResourceService, recordSignIn, gatewayConsent } = await arrangeGateway();

    // Action
    const result = oauthResourceService.authorizeResourceConsent(gatewayConsent(overrides));

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message }));
    expect(recordSignIn).not.toHaveBeenCalled();
  });

  test("should authorize a registered application only in its own organization", async () => {
    // Setup
    const { oauthResourceService, recordSignIn, gatewayConsent, client, addOrg, addMember, user } =
      await arrangeGateway();
    const { org: otherOrg } = addOrg({ name: "Other Corp" });
    await addMember(otherOrg.id, user.id);

    // Action
    const result = oauthResourceService.authorizeResourceConsent(
      gatewayConsent({ clientId: client.clientId, orgId: otherOrg.id })
    );

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "This application belongs to another organization and can only be authorized there."
      })
    );
    expect(recordSignIn).not.toHaveBeenCalled();
  });

  test("should refuse a user with no standing in the org", async () => {
    // Setup
    const { oauthResourceService, recordSignIn, gatewayConsent, userStore } = await arrangeGateway();
    const outsider = userStore.add();

    // Action
    const result = oauthResourceService.authorizeResourceConsent(gatewayConsent({ userId: outsider.id }));

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(recordSignIn).not.toHaveBeenCalled();
  });

  test("should refuse a session that has not completed the MFA the org requires", async () => {
    // Setup
    const { oauthResourceService, recordSignIn, gatewayConsent } = await arrangeGateway({ enforceMfa: true });

    // Action
    const result = oauthResourceService.authorizeResourceConsent(gatewayConsent());

    // Assert
    await expect(result).rejects.toThrow(
      new AuthenticationRefusedError({
        message: "Multi-factor authentication is required before authorizing this application"
      })
    );
    expect(recordSignIn).not.toHaveBeenCalled();
  });
});

describe("OauthTokenService.refreshTokens for a product's resource", () => {
  const refresh = (context: TFlow, refreshToken: string) =>
    context.oauthTokenService.refreshTokens({ clientId: PUBLIC_CLIENT_ID, refreshToken });

  test("should ask the product, keep the resource kind and record no MCP connection", async () => {
    // Setup
    const context = await arrangeGateway();
    const { tokens, tokenSessionId } = await context.signIn();

    // Action
    const refreshed = await refresh(context, tokens.refreshToken as string);

    // Assert
    expect(context.provider.checkRefresh).toHaveBeenCalledWith({
      resourceUrl: GATEWAY_RESOURCE,
      orgId: context.org.id,
      userId: context.user.id,
      tokenSessionId
    });
    expect(decodeToken(refreshed.accessToken)).toMatchObject({
      aud: GATEWAY_RESOURCE,
      oauthResourceKind: "agent-vault-mcp"
    });
    expect(await context.recordedConnections()).toEqual([]);
  });

  test("should take the kind from the session's recorded grant when an older pod re-signed the token without it", async () => {
    // Setup
    const context = await arrangeGateway();
    const { tokenSessionId } = await context.signIn();
    const session = context.sessionStore.findRow(tokenSessionId);
    const { refreshToken: withoutClaim } = context.sessionService.issueDelegatedTokens({
      claims: {
        oauthClientId: PUBLIC_CLIENT_ID,
        authMethod: AuthMethod.EMAIL,
        userId: context.user.id,
        tokenVersionId: tokenSessionId,
        organizationId: context.org.id,
        scopes: [],
        resource: GATEWAY_RESOURCE
      },
      access: { version: session?.accessVersion ?? 1, expiresIn: 600 },
      refresh: { version: session?.refreshVersion ?? 1, expiresIn: "1d" }
    });

    // Action
    const refreshed = await refresh(context, withoutClaim as string);

    // Assert
    expect(context.provider.checkRefresh).toHaveBeenCalledTimes(1);
    expect(decodeToken(refreshed.accessToken)).toMatchObject({ oauthResourceKind: "agent-vault-mcp" });
    expect(await context.recordedConnections()).toEqual([]);
  });

  test("should end the sign-in when the product refuses the refresh", async () => {
    // Setup
    const context = await arrangeGateway({}, async () => ({
      refused: true,
      reason: "This app was disconnected from Agent Vault. Connect it again."
    }));
    const { tokens, tokenSessionId } = await context.signIn();

    // Action
    const result = refresh(context, tokens.refreshToken as string);

    // Assert
    await expect(result).rejects.toThrow(
      new AuthenticationRefusedError({
        name: "InvalidToken",
        message: "This app was disconnected from Agent Vault. Connect it again."
      })
    );
    expect(context.sessionStore.findRow(tokenSessionId)).toBeNull();
  });

  test("should fail only that refresh when the product's check throws, signing nobody out", async () => {
    // Setup
    const outage = new Error("database unavailable");
    const context = await arrangeGateway({}, async () => {
      throw outage;
    });
    const { tokens, tokenSessionId } = await context.signIn();

    // Action
    const result = refresh(context, tokens.refreshToken as string);

    // Assert
    await expect(result).rejects.toThrow(outage);
    expect(context.sessionStore.findRow(tokenSessionId)).not.toBeNull();
  });

  test("should read the recorded grant once, on the primary, so a sign-in a moment old is found", async () => {
    // Setup
    const context = await arrangeGateway();
    const { tokens, tokenSessionId } = await context.signIn();
    const findBySessionId = vi.spyOn(context.oauthAuthorizationStore, "findBySessionId");

    // Action
    await refresh(context, tokens.refreshToken as string);

    // Assert
    expect(findBySessionId).toHaveBeenCalledTimes(1);
    expect(findBySessionId).toHaveBeenCalledWith(tokenSessionId, { readFrom: ReadFrom.Primary });
  });

  test("should refuse a token that claims a product's resource when its recorded grant is gone", async () => {
    // Setup
    const context = await arrangeGateway();
    const { tokens } = await context.signIn();
    vi.spyOn(context.oauthAuthorizationStore, "findBySessionId").mockResolvedValue(null);

    // Action
    const result = refresh(context, tokens.refreshToken as string);

    // Assert
    await expect(result).rejects.toThrow(
      new AuthenticationRefusedError({
        name: "InvalidToken",
        message: "This session is no longer valid. Sign in again."
      })
    );
    expect(context.provider.checkRefresh).not.toHaveBeenCalled();
  });

  test("should read no recorded grant when a REST API or Infisical MCP token is refreshed", async () => {
    // Setup
    const context = await arrangeGateway();
    const rest = await context.oauthTokenService.redeemAuthorizationCode({
      clientId: context.client.clientId,
      clientSecret: context.clientSecret,
      code: context.codeFrom((await context.oauthAuthorizationService.authorizeConsent(context.consent())).callbackUrl),
      redirectUri: REDIRECT_URI
    });
    const mcp = await context.oauthTokenService.redeemAuthorizationCode({
      clientId: PUBLIC_CLIENT_ID,
      code: context.codeFrom(
        (await context.oauthAuthorizationService.authorizeConsent(context.publicConsent())).callbackUrl
      ),
      redirectUri: REDIRECT_URI,
      codeVerifier: CODE_VERIFIER
    });
    const findBySessionId = vi.spyOn(context.oauthAuthorizationStore, "findBySessionId");

    // Action
    await context.oauthTokenService.refreshTokens({
      clientId: context.client.clientId,
      clientSecret: context.clientSecret,
      refreshToken: rest.refreshToken as string
    });
    await refresh(context, mcp.refreshToken as string);

    // Assert
    expect(findBySessionId).not.toHaveBeenCalled();
    expect(context.provider.checkRefresh).not.toHaveBeenCalled();
  });
});

describe("OauthResourceService.verifyResourceAccessToken", () => {
  const verify = (context: TFlow, accessToken: string, overrides: { orgId?: string; resourceUrl?: string } = {}) =>
    context.oauthResourceService.verifyResourceAccessToken({
      accessToken,
      kind: KIND,
      orgId: context.org.id,
      resourceUrl: GATEWAY_RESOURCE,
      ...overrides
    });

  test("should accept a live token for this resource and organization", async () => {
    // Setup
    const context = await arrangeGateway();
    const { tokens, tokenSessionId } = await context.signIn();

    // Action
    const signIn = await verify(context, tokens.accessToken);

    // Assert
    expect(signIn).toMatchObject({
      userId: context.user.id,
      orgId: context.org.id,
      rootOrgId: context.org.id,
      tokenSessionId,
      oauthClientId: PUBLIC_CLIENT_ID
    });
    expect(signIn.sessionLastUsed).toBeInstanceOf(Date);
    expect(signIn.expiresAt?.getTime()).toBeGreaterThan(Date.now());
  });

  test("should refuse a token it did not sign", async () => {
    // Setup
    const context = await arrangeGateway();
    const { tokens } = await context.signIn();
    const forged = crypto.jwt().sign(decodeToken(tokens.accessToken), `${TEST_AUTH_SECRET}-other`);

    // Action
    const result = verify(context, forged);

    // Assert
    await expect(result).rejects.toThrow(
      new AuthenticationRefusedError({ message: "The access token is invalid or has expired. Sign in again." })
    );
  });

  test("should refuse a token issued for another resource, another organization or the Infisical MCP server", async () => {
    // Setup
    const context = await arrangeGateway();
    const { tokens } = await context.signIn();
    const { callbackUrl } = await context.oauthAuthorizationService.authorizeConsent(context.publicConsent());
    const mcp = await context.oauthTokenService.redeemAuthorizationCode({
      clientId: PUBLIC_CLIENT_ID,
      code: context.codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI,
      codeVerifier: CODE_VERIFIER
    });

    // Action
    const otherResource = verify(context, tokens.accessToken, { resourceUrl: "https://mcp.other.com/mcp" });
    const otherOrg = verify(context, tokens.accessToken, { orgId: context.addOrg().org.id });
    const infisicalMcp = verify(context, mcp.accessToken, { resourceUrl: "https://app.example.com/api/mcp" });

    // Assert
    const refusal = new AuthenticationRefusedError({
      message: "This access token was not issued for this server. Sign in again."
    });
    await expect(otherResource).rejects.toThrow(refusal);
    await expect(otherOrg).rejects.toThrow(refusal);
    await expect(infisicalMcp).rejects.toThrow(refusal);
  });

  test("should answer from the primary when the replica has not seen a sign-in a moment old", async () => {
    // Setup
    const context = await arrangeGateway();
    const { tokens, tokenSessionId } = await context.signIn();
    const findBySessionId = vi.spyOn(context.oauthAuthorizationStore, "findBySessionId").mockResolvedValueOnce(null);

    // Action
    const signIn = await verify(context, tokens.accessToken);

    // Assert
    expect(signIn.tokenSessionId).toBe(tokenSessionId);
    expect(findBySessionId).toHaveBeenLastCalledWith(tokenSessionId, { readFrom: ReadFrom.Primary });
  });

  test("should refuse a sign-in that has ended", async () => {
    // Setup
    const context = await arrangeGateway();
    const { tokens, tokenSessionId } = await context.signIn();
    await context.sessionService.revokeSession({ id: tokenSessionId, userId: context.user.id });

    // Action
    const result = verify(context, tokens.accessToken);

    // Assert
    await expect(result).rejects.toThrow(
      new AuthenticationRefusedError({
        message: "Sign-in refused: Your session is no longer valid, please re-authenticate"
      })
    );
  });

  test("should refuse a sign-in whose recorded grant is for another organization", async () => {
    // Setup
    const context = await arrangeGateway();
    const { tokens } = await context.signIn();
    const recorded = await context.oauthAuthorizationStore.findBySessionId(
      String(decodeToken(tokens.accessToken).tokenVersionId)
    );
    vi.spyOn(context.oauthAuthorizationStore, "findBySessionId").mockResolvedValue({
      ...recorded,
      orgId: context.addOrg().org.id,
      productResource: KIND
    } as never);

    // Action
    const result = verify(context, tokens.accessToken);

    // Assert
    await expect(result).rejects.toThrow(
      new AuthenticationRefusedError({ message: "This sign-in has ended. Sign in again." })
    );
  });

  test("should refuse with a sign-in-again answer once the org's sign-in policy no longer allows the session", async () => {
    // Setup
    const context = await arrangeGateway();
    const { tokens } = await context.signIn();
    context.organizationStore.add({ ...context.org, ssoPolicy: { ...context.org.ssoPolicy, authEnforced: true } });

    // Action
    const result = verify(context, tokens.accessToken);

    // Assert
    await expect(result).rejects.toThrow(
      new AuthenticationRefusedError({
        message:
          "This organization requires you to sign in with its SSO. Connect the app again and sign in through your organization's SSO."
      })
    );
  });
});
