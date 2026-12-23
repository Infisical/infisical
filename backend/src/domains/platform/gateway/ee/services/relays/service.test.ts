import { randomUUID } from "node:crypto";

import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionRelayActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  identityPrincipal,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import {
  ResourceAuthMethodType,
  ResourceType,
  TResourceAuthMethodService
} from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { Gateway } from "../../models/gateway";
import { Relay } from "../../models/relay";
import { FakeHostValidationClient } from "../../testing/fake-host-validation-client";
import { FakeRelayCaService } from "../../testing/fake-relay-ca-service";
import { FakeRelayProbeClient } from "../../testing/fake-relay-probe-client";
import { buildInMemoryGatewayStores } from "../../testing/in-memory-gateway-stores";
import { RelayService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";

const ALL_RELAY_ACTIONS = Object.values(OrgPermissionRelayActions);

const relayPermission = (actions: OrgPermissionRelayActions[]) =>
  ActorPermission.of({
    rules: actions.length ? [{ action: actions, subject: OrgPermissionSubjects.Relay }] : [],
    usesNewPrivilegeSystem: true
  }) as never;

const setup = ({ actions = ALL_RELAY_ACTIONS }: { actions?: OrgPermissionRelayActions[] } = {}) => {
  const memory = buildInMemoryGatewayStores();
  const orgPermissionService = new FakeOrgPermissionService();
  const permissionLookups: { orgId?: string }[] = [];
  orgPermissionService.getOrgPermission = async (input) => {
    permissionLookups.push({ orgId: input.orgId });
    return relayPermission(actions);
  };
  const resourceAuthMethodService = new FakeResourceAuthMethodService();
  const relayCaService = new FakeRelayCaService(memory.relayStore);
  const relayProbeClient = new FakeRelayProbeClient();
  const hostValidationClient = new FakeHostValidationClient();
  const licenseService = new FakeLicenseService();
  const relayService = new RelayService(
    memory.transactionRunner,
    memory.relayStore,
    memory.gatewayStore,
    relayCaService,
    orgPermissionService,
    resourceAuthMethodService,
    relayProbeClient,
    hostValidationClient,
    licenseService
  );
  const org = actorOrg();
  const user = () => actorContext({ principal: userPrincipal(), org });
  const identity = (id = randomUUID()) => actorContext({ principal: identityPrincipal({ id }), org });
  const addRelay = async (input: { name?: string; host?: string; orgId?: string | null; identityId?: string }) => {
    const relay = Relay.create({
      name: input.name ?? `relay-${randomUUID().slice(0, 8)}`,
      host: input.host ?? "relay.example.com",
      orgId: input.orgId === undefined ? org.id : input.orgId,
      identityId: input.identityId
    });
    await memory.relayStore.insert(relay);
    return relay;
  };
  return {
    ...memory,
    relayService,
    licenseService,
    relayCaService,
    relayProbeClient,
    hostValidationClient,
    resourceAuthMethodService,
    permissionLookups,
    org,
    user,
    identity,
    addRelay
  };
};

describe("RelayService.registerRelay", () => {
  test("should create an org relay for the machine identity and return org server credentials", async () => {
    // Setup
    const { relayService, relayStore, identity, org } = setup();
    const actor = identity();

    // Action
    const credentials = await relayService.registerRelay({ host: "relay.example.com", name: "r1", actor });

    // Assert
    const stored = await relayStore.findByIdentity({ identityId: actor.principal.id, orgId: org.id });
    expect(stored?.toJSON()).toMatchObject({ name: "r1", host: "relay.example.com", orgId: org.id });
    expect(credentials.pki.serverCertificate).toBe(`server-cert:${org.id}:relay.example.com`);
  });

  test("should refuse a second relay for the same identity with another name or host", async () => {
    // Setup
    const { relayService, identity, addRelay, org } = setup();
    const actor = identity();
    await addRelay({ name: "r1", host: "a.example.com", identityId: actor.principal.id, orgId: org.id });

    // Action
    const result = relayService.registerRelay({ host: "b.example.com", name: "r1", actor });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          'Machine identity already has an existing relay with the name "r1" and host "a.example.com". Delete the existing relay or use a different machine identity.'
      })
    );
  });

  test("should refuse an identity without CreateRelays and create nothing", async () => {
    // Setup
    const { relayService, relayStore, identity, org } = setup({ actions: [OrgPermissionRelayActions.ListRelays] });

    // Action
    const result = relayService.registerRelay({ host: "relay.example.com", name: "r1", actor: identity() });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(await relayStore.list({ orgId: org.id })).toHaveLength(0);
  });

  test("should move an instance relay to its new host and return instance server credentials", async () => {
    // Setup
    const { relayService, relayStore, addRelay } = setup();
    const existing = await addRelay({ name: "shared", host: "old.example.com", orgId: null });

    // Action
    const credentials = await relayService.registerRelay({ host: "new.example.com", name: "shared" });

    // Assert
    expect((await relayStore.findById(existing.id))?.host).toBe("new.example.com");
    expect(credentials.pki.serverCertificate).toBe("server-cert:instance:new.example.com");
  });

  test("should check the host before anything else", async () => {
    // Setup
    const { relayService, relayStore, permissionLookups, hostValidationClient } = setup();
    hostValidationClient.refused.set("localhost", "Invalid host");

    // Action
    const result = relayService.registerRelay({ host: "localhost", name: "shared" });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Invalid host" }));
    expect(permissionLookups).toHaveLength(0);
    expect(await relayStore.list({ orgId: null })).toHaveLength(0);
  });
});

describe("RelayService.createRelay", () => {
  test("should create the relay with its auth method and return the view", async () => {
    // Setup
    const { relayService, relayStore, resourceAuthMethodService, user, org } = setup();

    // Action
    const result = await relayService.createRelay({
      name: "r1",
      host: "relay.example.com",
      authMethod: { method: ResourceAuthMethodType.Token },
      actor: user()
    });

    // Assert
    expect((await relayStore.findInOrg({ id: result.relay.id, orgId: org.id }))?.name).toBe("r1");
    expect(result.authMethod).toEqual({ method: ResourceAuthMethodType.Token, config: {} });
    expect(
      resourceAuthMethodService.state.findBinding({ type: ResourceType.Relay, id: result.relay.id })
    ).not.toBeNull();
    expect(result.canRevoke).toBe(false);
  });

  test("should read the new auth method from the primary, since the bind just committed", async () => {
    // Setup
    const { relayService, resourceAuthMethodService, user } = setup();
    const reads: (ReadFrom | undefined)[] = [];
    const getView = resourceAuthMethodService.getView.bind(resourceAuthMethodService);
    resourceAuthMethodService.getView = async (input: Parameters<TResourceAuthMethodService["getView"]>[0]) => {
      reads.push(input.readFrom);
      return getView(input);
    };

    // Action
    await relayService.createRelay({
      name: "r1",
      host: "relay.example.com",
      authMethod: { method: ResourceAuthMethodType.Token },
      actor: user()
    });

    // Assert
    expect(reads).toEqual([ReadFrom.Primary]);
  });

  test("should refuse a duplicate name and bind nothing", async () => {
    // Setup
    const { relayService, resourceAuthMethodService, user, addRelay } = setup();
    await addRelay({ name: "r1" });

    // Action
    const result = relayService.createRelay({
      name: "r1",
      host: "relay.example.com",
      authMethod: { method: ResourceAuthMethodType.Token },
      actor: user()
    });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: 'A relay named "r1" already exists' }));
    expect(resourceAuthMethodService.state.listBindings()).toHaveLength(0);
  });

  test("should refuse an actor without CreateRelays", async () => {
    // Setup
    const { relayService, user } = setup({ actions: [OrgPermissionRelayActions.ListRelays] });

    // Action
    const result = relayService.createRelay({
      name: "r1",
      host: "relay.example.com",
      authMethod: { method: ResourceAuthMethodType.Token },
      actor: user()
    });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("RelayService.createRelay resource limit", () => {
  const create = (relayService: RelayService, actor: ReturnType<ReturnType<typeof setup>["user"]>, name: string) =>
    relayService.createRelay({
      name,
      host: "relay.example.com",
      authMethod: { method: ResourceAuthMethodType.Token },
      actor
    });

  test("should refuse a relay past the plan's cap, counting sub-orgs but not instance relays", async () => {
    // Setup
    const { relayService, relayStore, licenseService, resourceAuthMethodService, user, org, addRelay } = setup();
    licenseService.setPlan(org.id, { platformRelaysPerOrgLimit: 2 });
    const subOrgId = randomUUID();
    relayStore.seedSubOrganization(subOrgId, org.id);
    await addRelay({});
    await addRelay({ orgId: subOrgId });
    await addRelay({ orgId: null });

    // Action
    const result = create(relayService, user(), "one-too-many");

    // Assert
    await expect(result).rejects.toThrow(
      "Your organization and its sub-organizations already have the maximum of 2 relays. Delete relays you no longer use before creating another."
    );
    expect(await relayStore.findByName({ name: "one-too-many", orgId: org.id })).toBeNull();
    expect(resourceAuthMethodService.state.listBindings()).toHaveLength(0);
  });

  test("should allow relays up to the plan's cap", async () => {
    // Setup
    const { relayService, relayStore, licenseService, user, org, addRelay } = setup();
    licenseService.setPlan(org.id, { platformRelaysPerOrgLimit: 2 });
    await addRelay({});

    // Action
    await create(relayService, user(), "last-slot");

    // Assert
    expect(await relayStore.countInOrgTree(org.id)).toBe(2);
  });

  test("should not count relays when the plan has no cap", async () => {
    // Setup
    const { relayService, relayStore, user } = setup();
    const countSpy = vi.spyOn(relayStore, "countInOrgTree");

    // Action
    await create(relayService, user(), "uncapped");

    // Assert
    expect(countSpy).not.toHaveBeenCalled();
  });
});

describe("RelayService.updateRelay", () => {
  test("should change the host", async () => {
    // Setup
    const { relayService, addRelay, user } = setup();
    const relay = await addRelay({ host: "old.example.com" });

    // Action
    const updated = await relayService.updateRelay({ relayId: relay.id, host: "new.example.com", actor: user() });

    // Assert
    expect(updated.host).toBe("new.example.com");
  });

  test("should answer another org's relay as not found before checking permission", async () => {
    // Setup
    const { relayService, addRelay, user, permissionLookups } = setup();
    const relay = await addRelay({ orgId: randomUUID() });

    // Action
    const result = relayService.updateRelay({ relayId: relay.id, host: "new.example.com", actor: user() });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: `Relay ${relay.id} not found` }));
    expect(permissionLookups).toHaveLength(0);
  });
});

describe("RelayService.deleteRelay", () => {
  test("should delete the org's relay", async () => {
    // Setup
    const { relayService, relayStore, addRelay, user } = setup();
    const relay = await addRelay({});

    // Action
    const deleted = await relayService.deleteRelay({ id: relay.id, actor: user() });

    // Assert
    expect(deleted.id).toBe(relay.id);
    expect(await relayStore.findById(relay.id)).toBeNull();
  });

  test("should refuse an instance relay as not found and keep it", async () => {
    // Setup
    const { relayService, relayStore, addRelay, user } = setup();
    const relay = await addRelay({ orgId: null });

    // Action
    const result = relayService.deleteRelay({ id: relay.id, actor: user() });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Relay not found" }));
    expect(await relayStore.findById(relay.id)).not.toBeNull();
  });

  test("should check permission before existence", async () => {
    // Setup
    const { relayService, user } = setup({ actions: [OrgPermissionRelayActions.ListRelays] });

    // Action
    const result = relayService.deleteRelay({ id: randomUUID(), actor: user() });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("RelayService.getRelays", () => {
  test("should list instance relays then the org's, leaving out other orgs'", async () => {
    // Setup
    const { relayService, addRelay, user } = setup();
    const orgRelay = await addRelay({ name: "org" });
    const instanceRelay = await addRelay({ name: "instance", orgId: null });
    await addRelay({ name: "other", orgId: randomUUID() });

    // Action
    const relays = await relayService.getRelays({ actor: user() });

    // Assert
    expect(relays.map((relay) => relay.id)).toEqual([instanceRelay.id, orgRelay.id]);
  });

  test("should let a gateway list relays without a permission check", async () => {
    // Setup
    const { relayService, org, permissionLookups } = setup({ actions: [] });
    const gateway = actorContext({ principal: { type: ActorType.GATEWAY, id: randomUUID() }, org });

    // Action
    const relays = await relayService.getRelays({ actor: gateway });

    // Assert
    expect(relays).toEqual([]);
    expect(permissionLookups).toHaveLength(0);
  });
});

describe("RelayService.getRelayDetails", () => {
  test("should return the relay with its auth method", async () => {
    // Setup
    const { relayService, resourceAuthMethodService, addRelay, user } = setup();
    const relay = await addRelay({});
    await resourceAuthMethodService.seed({
      resource: { type: ResourceType.Relay, id: relay.id },
      authMethod: { method: ResourceAuthMethodType.Token }
    });

    // Action
    const details = await relayService.getRelayDetails({ relayId: relay.id, actor: user() });

    // Assert
    expect(details.relay.id).toBe(relay.id);
    expect(details.authMethod.method).toBe(ResourceAuthMethodType.Token);
    expect(details.canRevoke).toBe(false);
  });

  test("should refuse a relay with no auth method", async () => {
    // Setup
    const { relayService, addRelay, user } = setup();
    const relay = await addRelay({});

    // Action
    const result = relayService.getRelayDetails({ relayId: relay.id, actor: user() });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Relay has no auth method configured" }));
  });

  test("should refuse an actor without ListRelays", async () => {
    // Setup
    const { relayService, addRelay, user } = setup({ actions: [] });
    const relay = await addRelay({});

    // Action
    const result = relayService.getRelayDetails({ relayId: relay.id, actor: user() });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("RelayService.getConnectedGateways", () => {
  test("should list the gateways connected through the relay", async () => {
    // Setup
    const { relayService, gatewayStore, addRelay, user, org } = setup();
    const relay = await addRelay({});
    const gateway = Gateway.create({ orgId: org.id, name: "gw" });
    await gatewayStore.insert(gateway);
    await gatewayStore.writeTransports({
      id: gateway.id,
      tokenVersion: gateway.tokenVersion,
      transports: { relayId: relay.id, directAddress: null, heartbeat: null, directHeartbeat: null }
    });

    // Action
    const gateways = await relayService.getConnectedGateways({ relayId: relay.id, actor: user() });

    // Assert
    expect(gateways).toEqual([{ id: gateway.id, name: "gw", createdAt: gateway.createdAt, heartbeat: null }]);
  });

  test("should answer another org's relay as not found", async () => {
    // Setup
    const { relayService, addRelay, user } = setup();
    const relay = await addRelay({ orgId: randomUUID() });

    // Action
    const result = relayService.getConnectedGateways({ relayId: relay.id, actor: user() });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: `Relay ${relay.id} not found` }));
  });
});

describe("RelayService.connectRelay", () => {
  test("should issue server credentials from the relay's org", async () => {
    // Setup
    const { relayService, addRelay, org } = setup();
    const relay = await addRelay({ host: "relay.example.com" });

    // Action
    const credentials = await relayService.connectRelay({ relayId: relay.id });

    // Assert
    expect(credentials.pki.serverCertificate).toBe(`server-cert:${org.id}:relay.example.com`);
  });

  test("should answer an instance relay as not found", async () => {
    // Setup
    const { relayService, addRelay } = setup();
    const relay = await addRelay({ orgId: null });

    // Action
    const result = relayService.connectRelay({ relayId: relay.id });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: `Relay ${relay.id} not found` }));
  });
});

describe("RelayService.heartbeatRelay", () => {
  test("should probe the relay with a one-minute certificate and record the heartbeat", async () => {
    // Setup
    const { relayService, relayStore, relayCaService, relayProbeClient, addRelay, org } = setup();
    const relay = await addRelay({ host: "relay.example.com" });

    // Action
    await relayService.heartbeatRelay({ relayId: relay.id });

    // Assert
    expect(relayCaService.clientRequests).toEqual([
      {
        relayId: relay.id,
        orgId: org.id,
        orgName: org.id,
        gatewayId: PLACEHOLDER_ID,
        gatewayName: "heartbeat",
        duration: 60 * 1000
      }
    ]);
    expect(relayProbeClient.probes[0]).toMatchObject({ relayHost: "relay.example.com", timeoutMs: 15000 });
    expect((await relayStore.findById(relay.id))?.heartbeat).toBeInstanceOf(Date);
  });

  test("should report an unreachable relay and leave its heartbeat unset", async () => {
    // Setup
    const { relayService, relayStore, relayProbeClient, addRelay } = setup();
    const relay = await addRelay({ name: "r1", host: "relay.example.com" });
    relayProbeClient.unreachable.set("relay.example.com", "TLS connection error: refused");

    // Action
    const result = relayService.heartbeatRelay({ relayId: relay.id });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Relay r1 is not reachable: TLS connection error: refused" })
    );
    expect((await relayStore.findById(relay.id))?.heartbeat).toBeNull();
  });
});

describe("RelayService.heartbeat", () => {
  test("should probe an instance relay as the placeholder org", async () => {
    // Setup
    const { relayService, relayCaService, addRelay } = setup();
    await addRelay({ name: "shared", orgId: null });

    // Action
    await relayService.heartbeat({ name: "shared" });

    // Assert
    expect(relayCaService.clientRequests[0]).toMatchObject({ orgId: PLACEHOLDER_ID, orgName: "heartbeat" });
  });

  test("should answer a relay outside the caller's org as not found", async () => {
    // Setup
    const { relayService, relayProbeClient, addRelay, identity } = setup();
    const actor = identity();
    await addRelay({ name: "r1", identityId: actor.principal.id });
    const outsider = actorContext({ principal: identityPrincipal(), org: actorOrg() });

    // Action
    const result = relayService.heartbeat({ name: "r1", actor: outsider });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Relay with name r1 not found." }));
    expect(relayProbeClient.probes).toHaveLength(0);
  });

  test("should probe an org relay as the caller's org", async () => {
    // Setup
    const { relayService, relayCaService, addRelay, identity, org } = setup();
    await addRelay({ name: "r1" });

    // Action
    await relayService.heartbeat({ name: "r1", actor: identity() });

    // Assert
    expect(relayCaService.clientRequests[0]).toMatchObject({ orgId: org.id, orgName: org.id });
  });

  test("should refuse an identity without CreateRelays", async () => {
    // Setup
    const { relayService, relayProbeClient, addRelay, identity } = setup({
      actions: [OrgPermissionRelayActions.ListRelays]
    });
    await addRelay({ name: "r1" });

    // Action
    const result = relayService.heartbeat({ name: "r1", actor: identity() });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(relayProbeClient.probes).toHaveLength(0);
  });
});
