import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto";

import { ResourceAuthMethodType } from "../../../ce/models/auth-method";
import { ResourceType, TResourceRef } from "../../../ce/models/resource-ref";
import { TBindAuthMethodInput } from "../../../ce/services/dependencies";
import { EnrollmentToken } from "../../models/enrollment-token";
import { buildResourceAuth, RESOURCE_AUTH_SECRET } from "../../testing/build-resource-auth";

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

const ORG_ID = "org-id";

const setup = () => {
  const h = buildResourceAuth();
  const bind = (resource: TResourceRef, authMethod: TBindAuthMethodInput) =>
    h.transactionRunner.run(({ tx }) => h.resourceAuthMethodService.within(tx).bind({ resource, authMethod }));
  return { h, bind };
};

describe("ResourceTokenService.mintEnrollmentToken", () => {
  test("should store the token's hash and return the plain token once", async () => {
    // Setup
    const { h, bind } = setup();
    const resource: TResourceRef = { type: ResourceType.Gateway, id: randomUUID() };
    await bind(resource, { method: ResourceAuthMethodType.Token });

    // Action
    const minted = await h.resourceTokenService.mintEnrollmentToken({ resource, orgId: ORG_ID });

    // Assert
    expect(minted.token.startsWith("gwe_")).toBe(true);
    expect(minted.ttl).toBe(3600);
    expect(minted.expiresAt.getTime() - minted.createdAt.getTime()).toBe(3600 * 1000);
    const stored = await h.enrollmentTokenStore.findByHash(EnrollmentToken.hash(minted.token));
    const binding = await h.resourceAuthBindingStore.findByResource(resource);
    expect(stored?.toJSON()).toMatchObject({ id: minted.id, orgId: ORG_ID, bindingId: binding!.id });
  });

  test("should prefix an Agent Vault proxy token with avp_", async () => {
    // Setup
    const { h, bind } = setup();
    const resource: TResourceRef = { type: ResourceType.AgentVaultProxy, id: randomUUID() };
    await bind(resource, { method: ResourceAuthMethodType.Token });

    // Action
    const minted = await h.resourceTokenService.mintEnrollmentToken({ resource, orgId: ORG_ID });

    // Assert
    expect(minted.token.startsWith("avp_")).toBe(true);
  });

  test("should replace a pending token", async () => {
    // Setup
    const { h, bind } = setup();
    const resource: TResourceRef = { type: ResourceType.Relay, id: randomUUID() };
    await bind(resource, { method: ResourceAuthMethodType.Token });
    const first = await h.resourceTokenService.mintEnrollmentToken({ resource, orgId: ORG_ID });

    // Action
    const second = await h.resourceTokenService.mintEnrollmentToken({ resource, orgId: ORG_ID });

    // Assert
    expect(await h.enrollmentTokenStore.findByHash(EnrollmentToken.hash(first.token))).toBeNull();
    expect((await h.enrollmentTokenStore.findByHash(EnrollmentToken.hash(second.token)))?.id).toBe(second.id);
  });

  test("should refuse a resource bound to another method", async () => {
    // Setup
    const { h, bind } = setup();
    const resource: TResourceRef = { type: ResourceType.Kmip, id: randomUUID() };
    await bind(resource, {
      method: ResourceAuthMethodType.Aws,
      config: { allowedPrincipalArns: "", allowedAccountIds: "123456789012" }
    });

    // Action
    const result = h.resourceTokenService.mintEnrollmentToken({ resource, orgId: ORG_ID });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    await expect(result).rejects.toThrow(
      "KMIP server is not configured for token authentication (current method: aws)"
    );
  });

  test("should refuse a resource with no binding", async () => {
    // Setup
    const { h } = setup();

    // Action
    const result = h.resourceTokenService.mintEnrollmentToken({
      resource: { type: ResourceType.Gateway, id: randomUUID() },
      orgId: ORG_ID
    });

    // Assert
    await expect(result).rejects.toThrow("Gateway is not configured for token authentication (current method: none)");
  });
});

describe("ResourceTokenService.issueAccessToken", () => {
  test.each([
    [ResourceType.Gateway, { gatewayId: "resource-1", authTokenType: AuthTokenType.GATEWAY_ACCESS_TOKEN }],
    [ResourceType.Relay, { relayId: "resource-1", authTokenType: AuthTokenType.RELAY_ACCESS_TOKEN }],
    [ResourceType.Kmip, { kmipServerId: "resource-1", authTokenType: AuthTokenType.KMIP_SERVER_ACCESS_TOKEN }],
    [
      ResourceType.AgentVaultProxy,
      { agentVaultProxyId: "resource-1", authTokenType: AuthTokenType.AGENT_VAULT_PROXY_ACCESS_TOKEN }
    ]
  ])("should sign the exact %s payload with no expiry", (type, expected) => {
    // Setup
    const { h } = setup();

    // Action
    const accessToken = h.resourceTokenService.issueAccessToken({
      resource: { type, id: "resource-1" },
      orgId: ORG_ID,
      tokenVersion: 4
    });

    // Assert
    const { iat, ...payload } = crypto.jwt().verify(accessToken, RESOURCE_AUTH_SECRET) as Record<string, unknown>;
    expect(typeof iat).toBe("number");
    expect(payload).toEqual({ ...expected, orgId: ORG_ID, tokenVersion: 4 });
  });
});
