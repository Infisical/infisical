import { randomUUID } from "node:crypto";

import { createMongoAbility, MongoAbility } from "@casl/ability";
import * as x509 from "@peculiar/x509";

import { TActorContext } from "@app/domains/lib/actor-context";
import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { OrgPermissionGatewayActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  identityPrincipal,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import {
  KubernetesTokenReviewMode,
  ResourceAuthMethodType,
  ResourceType
} from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";
import { ActorType } from "@app/lib/auth/actor-types";

import {
  GatewayUsageKind,
  TGatewayConnectedResources,
  TGatewayPoolConnectedResources,
  TGatewayV2ConnectionDetails
} from "../../../ce/services/dependencies";
import { FakeGatewayAttachService } from "../../../ce/testing/fake-gateway-attach-service";
import { FakeGatewayConnectionService } from "../../../ce/testing/fake-gateway-connection-service";
import { Gateway } from "../../models/gateway";
import { Relay } from "../../models/relay";
import { FakeHostValidationClient } from "../../testing/fake-host-validation-client";
import { FakeKubernetesGatewayReview } from "../../testing/fake-kubernetes-gateway-review";
import { FakeRelayCredentialIssuer } from "../../testing/fake-relay-credential-issuer";
import { buildInMemoryGatewayStores } from "../../testing/in-memory-gateway-stores";
import { TGatewayLoadCache, TGatewayProbeClient, TGatewayUsageReader } from "../dependencies";
import { OrgGatewayCaService } from "../org-gateway-ca/service";
import { GatewayService } from "./service";

const emptyResources = (): TGatewayConnectedResources => ({
  [GatewayUsageKind.AppConnections]: [],
  [GatewayUsageKind.DynamicSecrets]: [],
  [GatewayUsageKind.KubernetesAuths]: [],
  [GatewayUsageKind.PkiDiscoveryConfigs]: [],
  [GatewayUsageKind.PamAccounts]: [],
  [GatewayUsageKind.PamAccountTemplates]: []
});

const stubUsageReader = () => {
  const resources = new Map<string, TGatewayConnectedResources>();
  const counts = new Map<string, number>();
  const countCalls: string[][] = [];
  const reader: TGatewayUsageReader = {
    listForGateway: async (gatewayId) => resources.get(gatewayId) ?? emptyResources(),
    listKindForGateway: async (kind, gatewayId) => (resources.get(gatewayId) ?? emptyResources())[kind],
    countForGateways: async (gatewayIds) => {
      countCalls.push(gatewayIds);
      return new Map(gatewayIds.map((id) => [id, counts.get(id) ?? 0]));
    },
    listForPool: async (): Promise<TGatewayPoolConnectedResources> => {
      throw new Error("not used by GatewayService");
    },
    countForPools: async (): Promise<Map<string, number>> => {
      throw new Error("not used by GatewayService");
    }
  };
  return { reader, resources, counts, countCalls };
};

const stubKubernetesReview = () => {
  const review = new FakeKubernetesGatewayReview();
  return { review, dependents: review.dependents };
};

// Replies per transport: a details object with a direct address was asked for the direct transport.
const stubProbeClient = () => {
  const replies = {
    direct: async (): Promise<string> => '{"status":"ok","heartbeatTTL":120}',
    relay: async (): Promise<string> => "PONG"
  };
  const client: TGatewayProbeClient = {
    probe: (details: TGatewayV2ConnectionDetails) => (details.directAddress ? replies.direct() : replies.relay())
  };
  return { client, replies };
};

const stubHostValidation = () => {
  const client = new FakeHostValidationClient();
  return { client, checked: client.checkedDirectAddresses };
};

const recordingLoadTracker = () => {
  const reported: [string, number][] = [];
  const tracker: TGatewayLoadCache = {
    recordReportedLoad: async (gatewayId, activeChannels) => {
      reported.push([gatewayId, activeChannels]);
    },
    reserve: async () => {},
    claimLeastLoaded: async () => undefined,
    channelOpened: () => {},
    channelClosed: () => {},
    markSuspect: async () => {},
    getScores: async () => new Map(),
    getSuspect: async () => new Set<string>(),
    stop: () => {}
  };
  return { tracker, reported };
};

// Sends the direct address with direct-transport requests, so the probe stub can tell the transports apart.
const transportAwareConnections = () => {
  const connections = new FakeGatewayConnectionService();
  const platform = connections.getPlatformConnectionDetailsByGatewayId.bind(connections);
  connections.getPlatformConnectionDetailsByGatewayId = async (input) => {
    const details = await platform(input);
    return details && input.transport === "direct" ? { ...details, directAddress: "gw.internal:8443" } : details;
  };
  return connections;
};

const allGatewayActions = createMongoAbility<MongoAbility>([
  { action: Object.values(OrgPermissionGatewayActions), subject: OrgPermissionSubjects.Gateway }
]);

const RELAY_HOST = "relay.test";

const setup = ({
  ability = allGatewayActions,
  isCloud = false
}: { ability?: MongoAbility; isCloud?: boolean } = {}) => {
  const memory = buildInMemoryGatewayStores();
  const kms = new FakeKmsCore();
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async ({ actor, orgId }) => {
    if (orgId && orgId !== actor.org.id) throw new PermissionDeniedError({ message: "other org" });
    return ActorPermission.of({ rules: ability.rules, usesNewPrivilegeSystem: true }) as never;
  };
  const resourceAuthMethodService = new FakeResourceAuthMethodService();
  const orgGatewayCaService = new OrgGatewayCaService(
    memory.transactionRunner,
    memory.orgGatewayCaStore,
    kms.kmsDataKeyService
  );
  const gatewayConnectionService = transportAwareConnections();
  const relayCredentialIssuer = new FakeRelayCredentialIssuer();
  const usageReader = stubUsageReader();
  const gatewayAttachService = new FakeGatewayAttachService();
  const kubernetesReview = stubKubernetesReview();
  const loadTracker = recordingLoadTracker();
  const probeClient = stubProbeClient();
  const hostValidation = stubHostValidation();

  const gatewayService = new GatewayService(
    memory.transactionRunner,
    memory.gatewayStore,
    memory.relayStore,
    orgPermissionService,
    resourceAuthMethodService,
    orgGatewayCaService,
    gatewayConnectionService,
    relayCredentialIssuer,
    usageReader.reader,
    gatewayAttachService,
    kubernetesReview.review,
    kms.kmsDataKeyService,
    loadTracker.tracker,
    probeClient.client,
    hostValidation.client,
    isCloud
  );

  const org = actorOrg();
  memory.gatewayStore.seedOrganization(org.id, org.name);
  const user = actorContext({ principal: userPrincipal(), org });

  const addGateway = async ({
    orgId = org.id,
    name = `gw-${randomUUID()}`,
    identityId = null
  }: { orgId?: string; name?: string; identityId?: string | null } = {}) => {
    const gateway = Gateway.create({ orgId, name, identityId });
    await memory.gatewayStore.insert(gateway);
    return gateway;
  };
  const addRelay = async (name = "relay-a", orgId: string | null = org.id) => {
    const relay = Relay.create({ name, host: RELAY_HOST, orgId });
    await memory.relayStore.insert(relay);
    relayCredentialIssuer.addRelay({ id: relay.id, name, host: RELAY_HOST });
    return relay;
  };
  const gatewayActor = (gatewayId: string): TActorContext =>
    ({ ...user, principal: { type: ActorType.GATEWAY, id: gatewayId } }) as TActorContext;

  return {
    ...memory,
    org,
    user,
    gatewayService,
    resourceAuthMethodService,
    orgGatewayCaService,
    gatewayConnectionService,
    relayCredentialIssuer,
    usageReader,
    gatewayAttachService,
    kubernetesReview,
    loadTracker,
    probeClient,
    hostValidation,
    addGateway,
    addRelay,
    gatewayActor
  };
};

const tokenAuth = { method: ResourceAuthMethodType.Token } as const;

describe("GatewayService.createGateway", () => {
  test("should create the gateway and bind its auth method", async () => {
    // Setup
    const { gatewayService, user, resourceAuthMethodService, gatewayStore } = setup();

    // Action
    const { gateway: created, authMethod } = await gatewayService.createGateway({
      actor: user,
      name: "edge",
      authMethod: tokenAuth
    });

    // Assert
    expect(await gatewayStore.findById(created.id)).not.toBeNull();
    expect(authMethod.method).toBe(ResourceAuthMethodType.Token);
    const view = await resourceAuthMethodService.getView({
      resource: { type: ResourceType.Gateway, id: created.id },
      orgId: user.org.id,
      legacyIdentityId: null
    });
    expect(view?.method).toBe(ResourceAuthMethodType.Token);
  });

  test("should refuse the fifty-first gateway in an org", async () => {
    // Setup
    const { gatewayService, user, addGateway, gatewayStore } = setup();
    await Promise.all(Array.from({ length: 50 }, () => addGateway()));

    // Action
    const result = gatewayService.createGateway({ actor: user, name: "one-too-many", authMethod: tokenAuth });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Organization has reached the maximum limit of 50 gateways" })
    );
    expect(await gatewayStore.findByName({ orgId: user.org.id, name: "one-too-many" })).toBeNull();
  });

  test("should let only one of two concurrent creates take the last slot", async () => {
    // Setup
    const { gatewayService, user, addGateway } = setup();
    await Promise.all(Array.from({ length: 49 }, () => addGateway()));

    // Action
    const results = await Promise.allSettled([
      gatewayService.createGateway({ actor: user, name: "a", authMethod: tokenAuth }),
      gatewayService.createGateway({ actor: user, name: "b", authMethod: tokenAuth })
    ]);

    // Assert
    // The in-memory runner's rollback restores a whole-store snapshot, so the store count is not checked here.
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const refusal = results.find((result) => result.status === "rejected");
    expect((refusal as PromiseRejectedResult).reason).toEqual(
      new RuleViolationError({ message: "Organization has reached the maximum limit of 50 gateways" })
    );
  });

  test("should refuse a name already taken in the org", async () => {
    // Setup
    const { gatewayService, user, addGateway } = setup();
    await addGateway({ name: "edge" });

    // Action
    const result = gatewayService.createGateway({ actor: user, name: "edge", authMethod: tokenAuth });

    // Assert
    await expect(result).rejects.toThrow('A gateway named "edge" already exists');
  });

  test("should refuse an actor without create-gateways", async () => {
    // Setup
    const reader = createMongoAbility<MongoAbility>([
      { action: [OrgPermissionGatewayActions.ListGateways], subject: OrgPermissionSubjects.Gateway }
    ]);
    const { gatewayService, user, gatewayStore } = setup({ ability: reader });

    // Action
    const result = gatewayService.createGateway({ actor: user, name: "edge", authMethod: tokenAuth });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(await gatewayStore.countByOrg(user.org.id)).toBe(0);
  });

  test("should check the proxy, preflight and encrypt a Kubernetes reviewer before binding it", async () => {
    // Setup
    const { gatewayService, user, resourceAuthMethodService, gatewayAttachService, addGateway } = setup();
    const reviewer = await addGateway();
    gatewayAttachService.gateways.set(reviewer.id, user.org.id);

    // Action
    const { gateway: created } = await gatewayService.createGateway({
      actor: user,
      name: "edge",
      authMethod: {
        method: ResourceAuthMethodType.Kubernetes,
        config: {
          allowedNamespaces: "default",
          allowedNames: "gateway",
          allowedAudience: "",
          verifyTlsCertificate: true,
          tokenReviewMode: KubernetesTokenReviewMode.Gateway,
          gatewayV2Id: reviewer.id,
          caCertificate: "ca-pem"
        }
      }
    });

    // Assert
    expect(gatewayAttachService.calls.map((call) => call.method)).toEqual(["assertKubernetesProxyAttachable"]);
    expect(resourceAuthMethodService.preflights).toHaveLength(1);
    expect(resourceAuthMethodService.encryptions).toEqual([
      { orgId: user.org.id, caCertificate: "ca-pem", tokenReviewerJwt: undefined }
    ]);
    expect(
      await resourceAuthMethodService.findKubernetesProxyOf({ type: ResourceType.Gateway, id: created.id })
    ).toEqual({
      gatewayV2Id: reviewer.id,
      gatewayPoolId: null,
      tokenReviewMode: KubernetesTokenReviewMode.Gateway
    });
  });
});

describe("GatewayService.renameGateway", () => {
  test("should rename the gateway and return the previous name", async () => {
    // Setup
    const { gatewayService, user, addGateway } = setup();
    const gateway = await addGateway({ name: "old" });

    // Action
    const result = await gatewayService.renameGateway({ actor: user, gatewayId: gateway.id, name: "new" });

    // Assert
    expect(result.previousName).toBe("old");
    expect(result.gateway?.name).toBe("new");
  });

  test("should refuse another org's gateway as not found", async () => {
    // Setup
    const { gatewayService, user, addGateway } = setup();
    const gateway = await addGateway({ orgId: randomUUID(), name: "theirs" });

    // Action
    const result = gatewayService.renameGateway({ actor: user, gatewayId: gateway.id, name: "mine" });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: `Gateway ${gateway.id} not found` }));
  });
});

describe("GatewayService.assertGatewayNameAvailable", () => {
  test("should refuse a name another gateway in the org holds", async () => {
    // Setup
    const { gatewayService, user, addGateway } = setup();
    const gateway = await addGateway({ name: "edge" });
    await addGateway({ name: "core" });

    // Action
    const result = gatewayService.assertGatewayNameAvailable({ actor: user, gatewayId: gateway.id, name: "core" });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: 'A gateway named "core" already exists' }));
  });
});

describe("GatewayService.deleteGatewayById", () => {
  test("should delete the gateway", async () => {
    // Setup
    const { gatewayService, user, addGateway, gatewayStore } = setup();
    const gateway = await addGateway();

    // Action
    const deleted = await gatewayService.deleteGatewayById({ actor: user, id: gateway.id });

    // Assert
    expect(deleted.id).toBe(gateway.id);
    expect(await gatewayStore.findById(gateway.id)).toBeNull();
  });

  test("should refuse while other gateways review Kubernetes tokens through it", async () => {
    // Setup
    const { gatewayService, user, addGateway, kubernetesReview, gatewayStore } = setup();
    const gateway = await addGateway({ name: "reviewer" });
    kubernetesReview.dependents.set(gateway.id, ["a", "b"]);

    // Action
    const result = gatewayService.deleteGatewayById({ actor: user, id: gateway.id });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Gateway 'reviewer' reviews Kubernetes tokens for 'a', 'b'. Point those gateways at a different reviewer before deleting this one."
      })
    );
    expect(await gatewayStore.findById(gateway.id)).not.toBeNull();
  });

  test("should refuse while app connections route through it", async () => {
    // Setup
    const { gatewayService, user, addGateway, usageReader } = setup();
    const gateway = await addGateway({ name: "edge" });
    usageReader.resources.set(gateway.id, {
      ...emptyResources(),
      appConnections: [{ id: randomUUID(), name: "db", app: "postgres", projectName: null }]
    });

    // Action
    const result = gatewayService.deleteGatewayById({ actor: user, id: gateway.id });

    // Assert
    await expect(result).rejects.toThrow(
      "Gateway 'edge' is used by app connection(s) 'db'. Remove the gateway from those connections, or select a different gateway on them, before deleting it."
    );
  });

  test("should refuse a gateway other resources still reference", async () => {
    // Setup
    const { gatewayService, user, addGateway, gatewayStore } = setup();
    const gateway = await addGateway();
    gatewayStore.attachResource(gateway.id);

    // Action
    const result = gatewayService.deleteGatewayById({ actor: user, id: gateway.id });

    // Assert
    await expect(result).rejects.toThrow("Failed to delete gateway because it is attached to active resources");
  });
});

describe("GatewayService.listGateways", () => {
  test("should list the org's gateways with their connected resource counts in one batched read", async () => {
    // Setup
    const { gatewayService, user, addGateway, usageReader } = setup();
    const [a, b] = [await addGateway(), await addGateway()];
    await addGateway({ orgId: randomUUID() });
    usageReader.counts.set(a.id, 3);

    // Action
    const listed = await gatewayService.listGateways({ actor: user });

    // Assert
    expect(Object.fromEntries(listed.map((gateway) => [gateway.id, gateway.connectedResourcesCount]))).toEqual({
      [a.id]: 3,
      [b.id]: 0
    });
    expect(usageReader.countCalls).toHaveLength(1);
  });
});

describe("GatewayService.getGatewayById", () => {
  test("should return the gateway with its auth method and whether it can be revoked", async () => {
    // Setup
    const { gatewayService, user, addGateway, resourceAuthMethodService } = setup();
    const gateway = await addGateway();
    await resourceAuthMethodService.seed({
      resource: { type: ResourceType.Gateway, id: gateway.id },
      authMethod: tokenAuth
    });

    // Action
    const details = await gatewayService.getGatewayById({ actor: user, gatewayId: gateway.id });

    // Assert
    expect(details).toMatchObject({ id: gateway.id, orgName: "acme", canRevoke: false });
    expect(details.authMethod.method).toBe(ResourceAuthMethodType.Token);
  });

  test("should refuse another org's gateway as not found", async () => {
    // Setup
    const { gatewayService, user, addGateway, gatewayStore } = setup();
    const otherOrg = randomUUID();
    gatewayStore.seedOrganization(otherOrg, "other");
    const gateway = await addGateway({ orgId: otherOrg });

    // Action
    const result = gatewayService.getGatewayById({ actor: user, gatewayId: gateway.id });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: `Gateway ${gateway.id} not found` }));
  });

  test("should refuse a gateway with no auth method", async () => {
    // Setup
    const { gatewayService, user, addGateway } = setup();
    const gateway = await addGateway();

    // Action
    const result = gatewayService.getGatewayById({ actor: user, gatewayId: gateway.id });

    // Assert
    await expect(result).rejects.toThrow("Gateway has no auth method configured");
  });
});

describe("GatewayService.connectGateway", () => {
  test("should record the relay and issue server and relay credentials", async () => {
    // Setup
    const { gatewayService, org, addGateway, addRelay, gatewayStore } = setup();
    const gateway = await addGateway();
    const relay = await addRelay();

    // Action
    const credentials = await gatewayService.connectGateway({
      orgId: org.id,
      actorId: gateway.id,
      actorType: ActorType.GATEWAY,
      relayName: relay.name,
      tokenVersion: 0
    });

    // Assert
    expect((await gatewayStore.findById(gateway.id))?.relayId).toBe(relay.id);
    expect(credentials).toMatchObject({ gatewayId: gateway.id, relayHost: RELAY_HOST, directAddress: undefined });
    expect(credentials.ssh?.clientCertificate).toBe(`ssh-cert:${gateway.id}`);
    expect(new x509.X509Certificate(credentials.pki.serverCertificate).subject).toBe(`O=${org.id}, CN=Gateway`);
  });

  test("should name a new direct address in the server certificate", async () => {
    // Setup
    const { gatewayService, org, addGateway, hostValidation } = setup();
    const gateway = await addGateway();

    // Action
    const credentials = await gatewayService.connectGateway({
      orgId: org.id,
      actorId: gateway.id,
      actorType: ActorType.GATEWAY,
      directAddress: "gw.internal:8443",
      tokenVersion: 0
    });

    // Assert
    const san = new x509.X509Certificate(credentials.pki.serverCertificate).getExtension(
      x509.SubjectAlternativeNameExtension
    );
    expect(san?.names.toJSON()).toContainEqual({ type: "dns", value: "gw.internal" });
    expect(credentials.directAddress).toBe("gw.internal:8443");
    expect(hostValidation.checked).toEqual(["gw.internal:8443"]);
  });

  test("should refuse a token revoked since it was issued", async () => {
    // Setup
    const { gatewayService, org, addGateway, addRelay, gatewayStore } = setup();
    const gateway = await addGateway();
    const relay = await addRelay();
    await gatewayStore.bumpTokenVersion(gateway.id);

    // Action
    const result = gatewayService.connectGateway({
      orgId: org.id,
      actorId: gateway.id,
      actorType: ActorType.GATEWAY,
      relayName: relay.name,
      tokenVersion: 0
    });

    // Assert
    await expect(result).rejects.toThrow(new AuthenticationRefusedError({ message: "Gateway token has been revoked" }));
    expect((await gatewayStore.findById(gateway.id))?.relayId).toBeNull();
  });

  test("should refuse direct connections on Infisical Cloud", async () => {
    // Setup
    const { gatewayService, org, addGateway } = setup({ isCloud: true });
    const gateway = await addGateway();

    // Action
    const result = gatewayService.connectGateway({
      orgId: org.id,
      actorId: gateway.id,
      actorType: ActorType.GATEWAY,
      directAddress: "gw.internal:8443",
      tokenVersion: 0
    });

    // Assert
    await expect(result).rejects.toThrow("Direct gateway connections are not available on Infisical Cloud");
  });

  test("should refuse a relay name the org cannot see", async () => {
    // Setup
    const { gatewayService, org, addGateway, addRelay } = setup();
    const gateway = await addGateway();
    await addRelay("theirs", randomUUID());

    // Action
    const result = gatewayService.connectGateway({
      orgId: org.id,
      actorId: gateway.id,
      actorType: ActorType.GATEWAY,
      relayName: "theirs",
      tokenVersion: 0
    });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Relay theirs not found" }));
  });

  test("should refuse a connect that names no transport for a gateway without one", async () => {
    // Setup
    const { gatewayService, org, addGateway } = setup();
    const gateway = await addGateway();

    // Action
    const result = gatewayService.connectGateway({
      orgId: org.id,
      actorId: gateway.id,
      actorType: ActorType.GATEWAY,
      tokenVersion: 0
    });

    // Assert
    await expect(result).rejects.toThrow("No connection transport associated with this gateway");
  });

  test("should refuse an actor that is not a gateway", async () => {
    // Setup
    const { gatewayService, org } = setup();

    // Action
    const result = gatewayService.connectGateway({
      orgId: org.id,
      actorId: randomUUID(),
      actorType: ActorType.IDENTITY,
      tokenVersion: 0
    });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Invalid actor type for gateway connect" }));
  });
});

describe("GatewayService.registerGateway", () => {
  test("should upsert the identity's gateway and issue credentials", async () => {
    // Setup
    const { gatewayService, org, addRelay, gatewayStore } = setup();
    const relay = await addRelay();
    const identity = actorContext({ principal: identityPrincipal(), org });

    // Action
    const credentials = await gatewayService.registerGateway({ actor: identity, name: "edge", relayName: relay.name });

    // Assert
    const stored = await gatewayStore.findByIdentity({ identityId: identity.principal.id });
    expect(stored).toMatchObject({ name: "edge", relayId: relay.id });
    expect(credentials.gatewayId).toBe(stored?.id);
  });

  test("should refuse an identity registration without a relay or direct address", async () => {
    // Setup
    const { gatewayService, org } = setup();
    const identity = actorContext({ principal: identityPrincipal(), org });

    // Action
    const result = gatewayService.registerGateway({ actor: identity, name: "edge" });

    // Assert
    await expect(result).rejects.toThrow("A relay name or direct address is required");
  });
});

describe("GatewayService.heartbeat", () => {
  const withTransports = async (
    { gatewayStore, addGateway, addRelay }: ReturnType<typeof setup>,
    { direct, relay }: { direct: boolean; relay: boolean }
  ) => {
    const gateway = await addGateway();
    const relayRow = relay ? await addRelay() : null;
    await gatewayStore.writeTransports({
      id: gateway.id,
      tokenVersion: 0,
      transports: {
        relayId: relayRow?.id ?? null,
        directAddress: direct ? "gw.internal:8443" : null,
        heartbeat: null,
        directHeartbeat: null
      }
    });
    return gateway;
  };

  test("should save the agent's report and record each transport that answers", async () => {
    // Setup
    const context = setup();
    const gateway = await withTransports(context, { direct: true, relay: true });

    // Action
    await context.gatewayService.heartbeat({
      actor: context.gatewayActor(gateway.id),
      capabilities: { pkcs11: true }
    });

    // Assert
    const stored = await context.gatewayStore.findById(gateway.id);
    expect(stored?.capabilities).toEqual({ pkcs11: true });
    expect(stored?.directHeartbeat).not.toBeNull();
    expect(stored?.heartbeat).not.toBeNull();
  });

  test("should mark every transport down and raise the failure when none answers", async () => {
    // Setup
    const context = setup();
    const gateway = await withTransports(context, { direct: true, relay: false });
    context.probeClient.replies.direct = async () => {
      throw new Error("TCP connection timeout");
    };

    // Action
    const result = context.gatewayService.heartbeat({ actor: context.gatewayActor(gateway.id) });

    // Assert
    await expect(result).rejects.toThrow("TCP connection timeout");
    expect((await context.gatewayStore.findById(gateway.id))?.heartbeatTTL).toBe(0);
  });

  test("should store the gateway's reported status and a result for each probed transport", async () => {
    // Setup
    const context = setup();
    const gateway = await withTransports(context, { direct: true, relay: true });
    context.probeClient.replies.relay = async () => {
      throw new Error(
        "Failed to establish gateway mTLS: Client network socket disconnected before secure TLS connection was established"
      );
    };
    const status = {
      startedAt: "2026-12-14T10:00:00.123456789Z",
      uptimeSeconds: 120,
      os: "linux",
      arch: "amd64",
      deployMode: "systemd",
      clockSkewSeconds: -3,
      transports: {
        relay: {
          connected: false,
          lastError: { kind: "tcp_timeout", message: "dial tcp 10.0.0.9:2222: i/o timeout", at: "2026-12-14T10:01:00Z" }
        },
        api: { connected: true, lastConnectedAt: "2026-12-14T10:01:30Z" },
        future: { connected: true }
      }
    };

    // Action
    await context.gatewayService.heartbeat({ actor: context.gatewayActor(gateway.id), status });

    // Assert
    const stored = await context.gatewayStore.findById(gateway.id);
    if (!stored) throw new Error("gateway missing");
    const json = stored.toJSON();
    const reported = json.reportedStatus as { deployMode: string; transports: Record<string, { connected: boolean }> };
    expect(reported.deployMode).toBe("systemd");
    expect(reported.transports.relay.connected).toBe(false);
    expect(reported.transports.future).toBeUndefined();
    expect(json.reportedStatusAt).toBeInstanceOf(Date);
    const probes = (json.probeStatus as { transports: Record<string, unknown>[] }).transports;
    expect(probes.find((probe) => probe.transport === "direct")).toMatchObject({ ok: true });
    expect(probes.find((probe) => probe.transport === "relay")).toMatchObject({
      ok: false,
      hop: "relay_to_gateway",
      kind: "not_connected_to_relay"
    });
  });

  test("should keep the heartbeat working when the reported status can't be read", async () => {
    // Setup
    const context = setup();
    const gateway = await withTransports(context, { direct: true, relay: false });

    // Action
    await context.gatewayService.heartbeat({ actor: context.gatewayActor(gateway.id), status: { uptimeSeconds: -1 } });

    // Assert
    const stored = (await context.gatewayStore.findById(gateway.id))?.toJSON();
    expect(stored?.directHeartbeat).not.toBeNull();
    expect(stored?.reportedStatus).toBeNull();
  });

  test("should refuse a gateway with no configured transport", async () => {
    // Setup
    const context = setup();
    const gateway = await context.addGateway();

    // Action
    const result = context.gatewayService.heartbeat({ actor: context.gatewayActor(gateway.id) });

    // Assert
    await expect(result).rejects.toThrow(`Gateway ${gateway.id} has no configured connection transport`);
  });

  test("should refuse an identity with no gateway", async () => {
    // Setup
    const { gatewayService, org } = setup();
    const identity = actorContext({ principal: identityPrincipal(), org });

    // Action
    const result = gatewayService.heartbeat({ actor: identity });

    // Assert
    await expect(result).rejects.toThrow(`Gateway for identity ${identity.principal.id} not found.`);
  });
});

describe("GatewayService.triggerHeartbeat", () => {
  test("should explain which hop failed when no transport answers", async () => {
    // Setup
    const context = setup();
    const gateway = await context.addGateway();
    const relay = await context.addRelay();
    await context.gatewayStore.writeTransports({
      id: gateway.id,
      tokenVersion: 0,
      transports: { relayId: relay.id, directAddress: null, heartbeat: null, directHeartbeat: null }
    });
    context.probeClient.replies.relay = async () => {
      throw new Error("TLS connection error: connect ECONNREFUSED 10.0.0.9:8443");
    };

    // Action
    const result = context.gatewayService.triggerHeartbeat({ actor: context.user, id: gateway.id });

    // Assert
    await expect(result).rejects.toThrow(
      "Health check failed: Infisical could not reach the relay (the connection was refused)."
    );
  });
});

describe("GatewayService.reportMetrics", () => {
  test("should record the gateway's reported load", async () => {
    // Setup
    const { gatewayService, addGateway, gatewayActor, loadTracker } = setup();
    const gateway = await addGateway();

    // Action
    const result = await gatewayService.reportMetrics({ actor: gatewayActor(gateway.id), activeChannels: 4 });

    // Assert
    expect(result).toEqual({ gatewayId: gateway.id, activeChannels: 4 });
    expect(loadTracker.reported).toEqual([[gateway.id, 4]]);
  });

  test("should refuse a gateway from another org", async () => {
    // Setup
    const { gatewayService, addGateway, gatewayActor, loadTracker } = setup();
    const gateway = await addGateway({ orgId: randomUUID() });

    // Action
    const result = gatewayService.reportMetrics({ actor: gatewayActor(gateway.id), activeChannels: 4 });

    // Assert
    await expect(result).rejects.toThrow(`Gateway with ID '${gateway.id}' not found`);
    expect(loadTracker.reported).toEqual([]);
  });
});

describe("GatewayService.getPamSessionKey", () => {
  test("should create the key once and return it on every call, concurrent ones included", async () => {
    // Setup
    const { gatewayService, addGateway, gatewayActor } = setup();
    const gateway = await addGateway();
    const actor = gatewayActor(gateway.id);

    // Action
    const [a, b] = await Promise.all([
      gatewayService.getPamSessionKey({ actor }),
      gatewayService.getPamSessionKey({ actor })
    ]);
    const c = await gatewayService.getPamSessionKey({ actor });

    // Assert
    expect(a).toHaveLength(32);
    expect([b, c]).toEqual([a, a]);
  });

  test("should refuse an identity with no gateway", async () => {
    // Setup
    const { gatewayService, org } = setup();
    const identity = actorContext({ principal: identityPrincipal(), org });

    // Action
    const result = gatewayService.getPamSessionKey({ actor: identity });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Gateway not found" }));
  });
});
