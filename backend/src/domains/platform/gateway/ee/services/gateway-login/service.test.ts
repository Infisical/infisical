import { randomUUID } from "node:crypto";

import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionGatewayActions,
  OrgPermissionRelayActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import {
  KubernetesTokenReviewMode,
  ResourceAuthMethodType,
  ResourceType,
  TKubernetesConfigInput
} from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";
import { FakeResourceAuthState } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-state";
import { FakeResourceLoginService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-login-service";
import { FakeResourceTokenService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-token-service";

import { FakeGatewayAttachService } from "../../../ce/testing/fake-gateway-attach-service";
import { Gateway } from "../../models/gateway";
import { Relay } from "../../models/relay";
import { buildInMemoryGatewayStores } from "../../testing/in-memory-gateway-stores";
import { GatewayLoginService, TLoginResourceRef } from "./service";

const ALL_ACTIONS = {
  gateway: Object.values(OrgPermissionGatewayActions),
  relay: Object.values(OrgPermissionRelayActions)
};

type TActions = { gateway: OrgPermissionGatewayActions[]; relay: OrgPermissionRelayActions[] };

const permissionWith = ({ gateway, relay }: TActions) =>
  ActorPermission.of({
    rules: [
      ...(gateway.length ? [{ action: gateway, subject: OrgPermissionSubjects.Gateway }] : []),
      ...(relay.length ? [{ action: relay, subject: OrgPermissionSubjects.Relay }] : [])
    ],
    usesNewPrivilegeSystem: true
  }) as never;

const kubernetesConfig = (overrides: Partial<TKubernetesConfigInput> = {}): TKubernetesConfigInput => ({
  kubernetesHost: "https://k8s.example.com",
  allowedNamespaces: "default",
  allowedNames: "agent",
  allowedAudience: "",
  verifyTlsCertificate: true,
  tokenReviewMode: KubernetesTokenReviewMode.Api,
  ...overrides
});

const kubernetesInput = (overrides: Partial<TKubernetesConfigInput> = {}) => ({
  method: ResourceAuthMethodType.Kubernetes as const,
  ...kubernetesConfig(overrides)
});

const setup = ({ actions = ALL_ACTIONS }: { actions?: TActions } = {}) => {
  const memory = buildInMemoryGatewayStores();
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async () => permissionWith(actions);
  const state = new FakeResourceAuthState();
  const resourceAuthMethodService = new FakeResourceAuthMethodService(state);
  const resourceLoginService = new FakeResourceLoginService(state);
  const resourceTokenService = new FakeResourceTokenService(state);
  const gatewayAttachService = new FakeGatewayAttachService();
  const proxyCycleChecks: unknown[] = [];
  const proxyCycleRefusal: { error: Error | null } = { error: null };
  const kubernetesGatewayReview = {
    assertNoProxyCycle: async (input: unknown) => {
      proxyCycleChecks.push(input);
      if (proxyCycleRefusal.error) throw proxyCycleRefusal.error;
    }
  };
  const service = new GatewayLoginService(
    memory.transactionRunner,
    memory.gatewayStore,
    memory.relayStore,
    orgPermissionService,
    resourceAuthMethodService,
    resourceLoginService,
    resourceTokenService,
    gatewayAttachService,
    kubernetesGatewayReview
  );
  const org = actorOrg();
  const actor = actorContext({ principal: userPrincipal(), org });
  const addGateway = async (input: { orgId?: string; identityId?: string } = {}) => {
    const gateway = Gateway.create({ orgId: input.orgId ?? org.id, name: "gw", identityId: input.identityId });
    await memory.gatewayStore.insert(gateway);
    return { gateway, ref: { type: ResourceType.Gateway, id: gateway.id } as TLoginResourceRef };
  };
  const addRelay = async (input: { orgId?: string | null } = {}) => {
    const relay = Relay.create({
      name: "relay",
      host: "relay.example.com",
      orgId: input.orgId === undefined ? org.id : input.orgId
    });
    await memory.relayStore.insert(relay);
    return { relay, ref: { type: ResourceType.Relay, id: relay.id } as TLoginResourceRef };
  };
  return {
    ...memory,
    service,
    state,
    resourceAuthMethodService,
    resourceLoginService,
    resourceTokenService,
    gatewayAttachService,
    proxyCycleChecks,
    proxyCycleRefusal,
    org,
    actor,
    addGateway,
    addRelay
  };
};

describe("GatewayLoginService cloud logins", () => {
  test("should bump the gateway's token version and sign an access token for it on an AWS login", async () => {
    // Setup
    const { service, resourceLoginService, gatewayStore, addGateway, org } = setup();
    const { gateway, ref } = await addGateway();
    resourceLoginService.succeedAws(ref, { configId: "cfg", principalArn: "arn:aws:iam::1:role/r", accountId: "1" });

    // Action
    const result = await service.loginWithAws({
      resource: ref,
      iamHttpRequestMethod: "POST",
      iamRequestBody: "",
      iamRequestHeaders: ""
    });

    // Assert
    expect(result).toEqual({
      accessToken: `access:${ResourceType.Gateway}:${gateway.id}:1`,
      resourceId: gateway.id,
      resourceName: "gw",
      orgId: org.id,
      configId: "cfg",
      principalArn: "arn:aws:iam::1:role/r",
      accountId: "1"
    });
    expect((await gatewayStore.findById(gateway.id))?.tokenVersion).toBe(1);
  });

  test("should sign a relay's access token on a GCP login", async () => {
    // Setup
    const { service, resourceLoginService, addRelay } = setup();
    const { relay, ref } = await addRelay();
    resourceLoginService.succeedGcp(ref, { configId: "cfg", serviceAccountEmail: "sa@example.com" });

    // Action
    const result = await service.loginWithGcp({ resource: ref, jwt: "jwt" });

    // Assert
    expect(result.accessToken).toBe(`access:${ResourceType.Relay}:${relay.id}:1`);
    expect(result.serviceAccountEmail).toBe("sa@example.com");
  });

  test("should pass the gateway proxy resolver to a Kubernetes login", async () => {
    // Setup
    const { service, resourceLoginService, addGateway } = setup();
    const { ref } = await addGateway();
    resourceLoginService.succeedKubernetes(ref, { configId: "cfg", namespace: "default", serviceAccountName: "agent" });
    const verify = vi.spyOn(resourceLoginService, "verifyKubernetes");

    // Action
    await service.loginWithKubernetes({ resource: ref, jwt: "jwt" });

    // Assert
    expect(verify.mock.calls[0][0].proxyResolver).toBeTypeOf("function");
  });

  test("should answer an unknown gateway as invalid credentials without checking them", async () => {
    // Setup
    const { service, resourceTokenService } = setup();

    // Action
    const result = service.loginWithAws({
      resource: { type: ResourceType.Gateway, id: randomUUID() },
      iamHttpRequestMethod: "POST",
      iamRequestBody: "",
      iamRequestHeaders: ""
    });

    // Assert
    await expect(result).rejects.toThrow(new AuthenticationRefusedError({ message: "Invalid gateway credentials" }));
    expect(resourceTokenService.issued).toHaveLength(0);
  });

  test("should answer an instance relay as invalid credentials", async () => {
    // Setup
    const { service, addRelay } = setup();
    const { ref } = await addRelay({ orgId: null });

    // Action
    const result = service.loginWithGcp({ resource: ref, jwt: "jwt" });

    // Assert
    await expect(result).rejects.toThrow(new AuthenticationRefusedError({ message: "Invalid relay credentials" }));
  });

  test("should keep the token version when the credential is refused", async () => {
    // Setup
    const { service, resourceLoginService, gatewayStore, addGateway } = setup();
    const { gateway, ref } = await addGateway();
    const refusal = new AuthenticationRefusedError({ message: "Access denied: principal not allowed" });
    resourceLoginService.refuse(ref, ResourceAuthMethodType.Aws, refusal);

    // Action
    const result = service.loginWithAws({
      resource: ref,
      iamHttpRequestMethod: "POST",
      iamRequestBody: "",
      iamRequestHeaders: ""
    });

    // Assert
    await expect(result).rejects.toThrow(refusal);
    expect((await gatewayStore.findById(gateway.id))?.tokenVersion).toBe(0);
  });
});

describe("GatewayLoginService.loginWithToken", () => {
  test("should consume the enrollment token, bump the version and sign an access token", async () => {
    // Setup
    const { service, resourceAuthMethodService, resourceTokenService, gatewayStore, addGateway, org } = setup();
    const { gateway, ref } = await addGateway();
    await resourceAuthMethodService.seed({ resource: ref, authMethod: { method: ResourceAuthMethodType.Token } });
    const { token, id } = await resourceTokenService.mintEnrollmentToken({ resource: ref, orgId: org.id });

    // Action
    const result = await service.loginWithToken({ token, expectedResourceType: ResourceType.Gateway });

    // Assert
    expect(result).toEqual({
      accessToken: `access:${ResourceType.Gateway}:${gateway.id}:1`,
      resourceType: ResourceType.Gateway,
      resourceId: gateway.id,
      resourceName: "gw",
      orgId: org.id,
      enrollmentTokenId: id
    });
    expect((await gatewayStore.findById(gateway.id))?.tokenVersion).toBe(1);
    await expect(service.loginWithToken({ token, expectedResourceType: ResourceType.Gateway })).rejects.toThrow(
      "Invalid enrollment token"
    );
  });

  test("should refuse a gateway token presented as a relay token and leave it usable", async () => {
    // Setup
    const { service, resourceAuthMethodService, resourceTokenService, addGateway, org } = setup();
    const { ref } = await addGateway();
    await resourceAuthMethodService.seed({ resource: ref, authMethod: { method: ResourceAuthMethodType.Token } });
    const { token } = await resourceTokenService.mintEnrollmentToken({ resource: ref, orgId: org.id });

    // Action
    const result = service.loginWithToken({ token, expectedResourceType: ResourceType.Relay });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    await expect(service.loginWithToken({ token, expectedResourceType: ResourceType.Gateway })).resolves.toBeDefined();
  });
  test("should answer a gateway deleted after its token was minted as not found", async () => {
    // Setup
    const { service, resourceAuthMethodService, resourceTokenService, gatewayStore, addGateway, org } = setup();
    const { gateway, ref } = await addGateway();
    await resourceAuthMethodService.seed({ resource: ref, authMethod: { method: ResourceAuthMethodType.Token } });
    const { token } = await resourceTokenService.mintEnrollmentToken({ resource: ref, orgId: org.id });
    await gatewayStore.delete(gateway.id);

    // Action
    const result = service.loginWithToken({ token, expectedResourceType: ResourceType.Gateway });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: `Gateway ${gateway.id} not found` }));
    expect(resourceTokenService.issued).toHaveLength(0);
  });

  test("should refuse a token for a relay with no org", async () => {
    // Setup
    const { service, resourceAuthMethodService, resourceTokenService, addRelay, org } = setup();
    const { ref } = await addRelay({ orgId: null });
    await resourceAuthMethodService.seed({ resource: ref, authMethod: { method: ResourceAuthMethodType.Token } });
    const { token } = await resourceTokenService.mintEnrollmentToken({ resource: ref, orgId: org.id });

    // Action
    const result = service.loginWithToken({ token, expectedResourceType: ResourceType.Relay });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Enrollment token is not linked to a resource" })
    );
    expect(resourceTokenService.issued).toHaveLength(0);
  });
});

describe("GatewayLoginService.mintEnrollmentToken", () => {
  test("should mint a token for a token-bound gateway without bumping its version", async () => {
    // Setup
    const { service, resourceAuthMethodService, gatewayStore, addGateway, actor, org } = setup();
    const { gateway, ref } = await addGateway();
    await resourceAuthMethodService.seed({ resource: ref, authMethod: { method: ResourceAuthMethodType.Token } });

    // Action
    const minted = await service.mintEnrollmentToken({ resource: ref, actor });

    // Assert
    expect(minted).toMatchObject({ resourceName: "gw", orgId: org.id, ttl: 3600 });
    expect((await gatewayStore.findById(gateway.id))?.tokenVersion).toBe(0);
  });

  test("should answer another org's gateway as not found", async () => {
    // Setup
    const { service, addGateway, actor } = setup();
    const { gateway, ref } = await addGateway({ orgId: randomUUID() });

    // Action
    const result = service.mintEnrollmentToken({ resource: ref, actor });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: `Gateway ${gateway.id} not found` }));
  });

  test("should refuse an actor without EditRelays for a relay", async () => {
    // Setup
    const { service, addRelay, actor } = setup({
      actions: { gateway: ALL_ACTIONS.gateway, relay: [OrgPermissionRelayActions.ListRelays] }
    });
    const { ref } = await addRelay();

    // Action
    const result = service.mintEnrollmentToken({ resource: ref, actor, intent: "create" });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("GatewayLoginService.revokeAccess", () => {
  test("should drop pending tokens, bump the version and clear the gateway's transports", async () => {
    // Setup
    const { service, resourceAuthMethodService, resourceTokenService, state, gatewayStore, addGateway, actor, org } =
      setup();
    const { gateway, ref } = await addGateway();
    await gatewayStore.writeTransports({
      id: gateway.id,
      tokenVersion: 0,
      transports: { relayId: randomUUID(), directAddress: "10.0.0.1:8443", heartbeat: null, directHeartbeat: null }
    });
    await resourceAuthMethodService.seed({ resource: ref, authMethod: { method: ResourceAuthMethodType.Token } });
    await resourceTokenService.mintEnrollmentToken({ resource: ref, orgId: org.id });

    // Action
    const result = await service.revokeAccess({ resource: ref, actor });

    // Assert
    expect(result).toEqual({
      resourceId: gateway.id,
      resourceName: "gw",
      orgId: org.id,
      method: ResourceAuthMethodType.Token
    });
    const stored = await gatewayStore.findById(gateway.id);
    expect(stored?.tokenVersion).toBe(1);
    expect(stored?.relayId).toBeNull();
    expect(stored?.directAddress).toBeNull();
    expect(state.pendingEnrollmentTokens(state.findBinding(ref)!.id)).toHaveLength(0);
  });

  test("should bump a relay's version", async () => {
    // Setup
    const { service, resourceAuthMethodService, relayStore, addRelay, actor } = setup();
    const { relay, ref } = await addRelay();
    await resourceAuthMethodService.seed({ resource: ref, authMethod: { method: ResourceAuthMethodType.Token } });

    // Action
    await service.revokeAccess({ resource: ref, actor });

    // Assert
    expect((await relayStore.findById(relay.id))?.tokenVersion).toBe(1);
  });

  test("should answer an identity-bound gateway with no binding as not configured", async () => {
    // Setup
    const { service, addGateway, actor } = setup();
    const { ref } = await addGateway({ identityId: randomUUID() });

    // Action
    const result = service.revokeAccess({ resource: ref, actor });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Gateway has no auth method configured" }));
  });

  test("should refuse an identity-bound gateway that has a binding and keep its version", async () => {
    // Setup
    const { service, resourceAuthMethodService, gatewayStore, addGateway, actor } = setup();
    const { gateway, ref } = await addGateway({ identityId: randomUUID() });
    await resourceAuthMethodService.seed({ resource: ref, authMethod: { method: ResourceAuthMethodType.Token } });

    // Action
    const result = service.revokeAccess({ resource: ref, actor });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Identity-bound gateways cannot be revoked directly. Create a new gateway with AWS, GCP, Kubernetes, or Token auth instead."
      })
    );
    expect((await gatewayStore.findById(gateway.id))?.tokenVersion).toBe(0);
  });

  test("should refuse an actor without RevokeGatewayAccess", async () => {
    // Setup
    const { service, addGateway, actor } = setup({
      actions: { gateway: [OrgPermissionGatewayActions.EditGateways], relay: [] }
    });
    const { ref } = await addGateway();

    // Action
    const result = service.revokeAccess({ resource: ref, actor });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("GatewayLoginService.setAuthMethod", () => {
  test("should switch a gateway to AWS without bumping its version", async () => {
    // Setup
    const { service, gatewayStore, addGateway, actor } = setup();
    const { gateway, ref } = await addGateway();

    // Action
    const result = await service.setAuthMethod({
      resource: ref,
      authMethod: { method: ResourceAuthMethodType.Aws, allowedPrincipalArns: "arn", allowedAccountIds: "1" },
      actor
    });

    // Assert
    expect(result).toMatchObject({ resourceId: gateway.id, resourceName: "gw" });
    expect(result.authMethod.method).toBe(ResourceAuthMethodType.Aws);
    expect((await gatewayStore.findById(gateway.id))?.tokenVersion).toBe(0);
  });

  test("should refuse a legacy identity gateway before any Kubernetes check", async () => {
    // Setup
    const { service, addGateway, actor, proxyCycleChecks, gatewayAttachService } = setup();
    const { ref } = await addGateway({ identityId: randomUUID() });

    // Action
    const result = service.setAuthMethod({ resource: ref, authMethod: kubernetesInput(), actor });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "This gateway is using legacy machine identity auth. Create a new gateway with the desired auth method instead of migrating this one."
      })
    );
    expect(proxyCycleChecks).toHaveLength(0);
    expect(gatewayAttachService.calls).toHaveLength(0);
  });

  test("should check a gateway's Kubernetes proxy for cycles and attachability", async () => {
    // Setup
    const { service, addGateway, actor, proxyCycleChecks, gatewayAttachService } = setup();
    const { gateway, ref } = await addGateway();
    const reviewer = randomUUID();

    // Action
    await service.setAuthMethod({ resource: ref, authMethod: kubernetesInput({ gatewayV2Id: reviewer }), actor });

    // Assert
    expect(proxyCycleChecks).toEqual([
      { resourceGatewayId: gateway.id, proxy: { gatewayV2Id: reviewer, gatewayPoolId: undefined } }
    ]);
    expect(gatewayAttachService.calls).toEqual([
      {
        method: "assertKubernetesProxyAttachable",
        input: {
          actor,
          proxy: { gatewayV2Id: reviewer, gatewayPoolId: undefined, tokenReviewMode: KubernetesTokenReviewMode.Api },
          previousGatewayV2Id: undefined
        }
      }
    ]);
  });

  test("should not check a relay's Kubernetes proxy for cycles", async () => {
    // Setup
    const { service, addRelay, actor, proxyCycleChecks } = setup();
    const { ref } = await addRelay();

    // Action
    await service.setAuthMethod({ resource: ref, authMethod: kubernetesInput(), actor });

    // Assert
    expect(proxyCycleChecks).toHaveLength(0);
  });

  test("should keep the previous API-mode reviewer gateway as an existing attachment", async () => {
    // Setup
    const { service, resourceAuthMethodService, addGateway, actor, gatewayAttachService, org } = setup();
    const { ref } = await addGateway();
    const reviewer = randomUUID();
    gatewayAttachService.orgsRequiringPools.add(org.id);
    await resourceAuthMethodService.seed({
      resource: ref,
      authMethod: { method: ResourceAuthMethodType.Kubernetes, config: kubernetesConfig({ gatewayV2Id: reviewer }) }
    });

    // Action
    const result = service.setAuthMethod({
      resource: ref,
      authMethod: kubernetesInput({ gatewayV2Id: reviewer, allowedNames: "other" }),
      actor
    });

    // Assert
    await expect(result).resolves.toBeDefined();
  });

  test("should not keep a gateway-mode reviewer when switching to API mode", async () => {
    // Setup
    const { service, resourceAuthMethodService, addGateway, actor, gatewayAttachService, org } = setup();
    const { ref } = await addGateway();
    const reviewer = randomUUID();
    gatewayAttachService.orgsRequiringPools.add(org.id);
    await resourceAuthMethodService.seed({
      resource: ref,
      authMethod: {
        method: ResourceAuthMethodType.Kubernetes,
        config: kubernetesConfig({ gatewayV2Id: reviewer, tokenReviewMode: KubernetesTokenReviewMode.Gateway })
      }
    });

    // Action
    const result = service.setAuthMethod({
      resource: ref,
      authMethod: kubernetesInput({ gatewayV2Id: reviewer }),
      actor
    });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
  });

  test("should stop at a proxy cycle before the method changes", async () => {
    // Setup
    const { service, addGateway, actor, proxyCycleRefusal, state } = setup();
    const { ref } = await addGateway();
    proxyCycleRefusal.error = new RuleViolationError({ message: "cycle" });

    // Action
    const result = service.setAuthMethod({
      resource: ref,
      authMethod: kubernetesInput({ gatewayV2Id: ref.id }),
      actor
    });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "cycle" }));
    expect(state.findBinding(ref)).toBeNull();
  });
});

describe("GatewayLoginService.getAuthMethodView", () => {
  test("should return the bound method", async () => {
    // Setup
    const { service, resourceAuthMethodService, addRelay, actor } = setup();
    const { ref } = await addRelay();
    await resourceAuthMethodService.seed({ resource: ref, authMethod: { method: ResourceAuthMethodType.Token } });

    // Action
    const view = await service.getAuthMethodView({ resource: ref, actor });

    // Assert
    expect(view).toEqual({ method: ResourceAuthMethodType.Token, config: {} });
  });

  test("should answer a legacy identity gateway with its identity view", async () => {
    // Setup
    const { service, addGateway, actor } = setup();
    const identityId = randomUUID();
    const { ref } = await addGateway({ identityId });

    // Action
    const view = await service.getAuthMethodView({ resource: ref, actor });

    // Assert
    expect(view).toEqual({ method: ResourceAuthMethodType.Identity, config: { identityId, identityName: null } });
  });

  test("should answer a gateway with no binding as not configured", async () => {
    // Setup
    const { service, addGateway, actor } = setup();
    const { ref } = await addGateway();

    // Action
    const result = service.getAuthMethodView({ resource: ref, actor });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Gateway has no auth method configured" }));
  });

  test("should refuse an actor without ListGateways", async () => {
    // Setup
    const { service, addGateway, actor } = setup({ actions: { gateway: [], relay: ALL_ACTIONS.relay } });
    const { ref } = await addGateway();

    // Action
    const result = service.getAuthMethodView({ resource: ref, actor });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("GatewayLoginService.canRevoke", () => {
  test("should report a gateway with a live access token as revocable", async () => {
    // Setup
    const { service, addGateway } = setup();
    const { ref } = await addGateway();

    // Action
    const revocable = await service.canRevoke({ resource: ref, tokenVersion: 1, identityId: null });

    // Assert
    expect(revocable).toBe(true);
  });
});
