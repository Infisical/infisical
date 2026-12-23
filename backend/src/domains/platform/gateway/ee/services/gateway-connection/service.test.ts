import { randomUUID } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { RuleViolationError } from "@app/domains/lib/errors";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { PamAccountType } from "@app/ee/services/pam/pam-enums";

import { GatewayConfigNotFoundError } from "../../../ce/models/gateway-config-not-found-error";
import { GatewayTransport } from "../../../ce/models/gateway-transport";
import {
  GATEWAY_ACTOR_OID,
  GATEWAY_ROUTING_INFO_OID,
  GatewayProxyProtocol,
  PAM_INFO_OID
} from "../../../ce/services/dependencies";
import { FakeGatewayAgent } from "../../../ce/testing/fake-gateway-agent";
import { FakeGatewayConnectionService } from "../../../ce/testing/fake-gateway-connection-service";
import { Gateway } from "../../models/gateway";
import { FakeRelayCredentialIssuer } from "../../testing/fake-relay-credential-issuer";
import { buildInMemoryGatewayStores } from "../../testing/in-memory-gateway-stores";
import { OrgGatewayCaService } from "../org-gateway-ca/service";
import { GatewayConnectionService } from "./service";

const RELAY_ID = randomUUID();

const setup = () => {
  const memory = buildInMemoryGatewayStores();
  const orgGatewayCaService = new OrgGatewayCaService(
    memory.transactionRunner,
    memory.orgGatewayCaStore,
    new FakeKmsCore().kmsDataKeyService
  );
  const relays = new FakeRelayCredentialIssuer().addRelay({ id: RELAY_ID, name: "relay-a", host: "relay.test" });
  const tunnel = new FakeGatewayConnectionService();
  const agent = new FakeGatewayAgent();
  const gatewayConnectionService = new GatewayConnectionService(
    memory.gatewayStore,
    orgGatewayCaService,
    relays,
    tunnel,
    agent
  );

  // A gateway in a fresh org with a CA set, reachable on the transports given.
  const addGateway = async ({
    relayId = null,
    directAddress = null,
    withCas = true
  }: { relayId?: string | null; directAddress?: string | null; withCas?: boolean } = {}) => {
    const orgId = randomUUID();
    memory.gatewayStore.seedOrganization(orgId, "acme");
    const gateway = Gateway.create({ orgId, name: `gw-${randomUUID()}` });
    await memory.gatewayStore.insert(gateway);
    await memory.gatewayStore.writeTransports({
      id: gateway.id,
      tokenVersion: 0,
      transports: { relayId, directAddress, heartbeat: null, directHeartbeat: null }
    });
    if (directAddress) {
      await memory.gatewayStore.recordProbe(gateway.id, { transport: "direct", at: new Date(), heartbeatTTL: 180 });
    }
    if (withCas) await orgGatewayCaService.getOrgCas(orgId);
    return { orgId, gatewayId: gateway.id };
  };

  return { ...memory, relays, orgGatewayCaService, gatewayConnectionService, addGateway, tunnel, agent };
};

const jsonExtension = (certificate: x509.X509Certificate, oid: string) => {
  const extension = certificate.extensions.find((candidate) => candidate.type === oid);
  return extension ? (JSON.parse(Buffer.from(extension.value).toString()) as unknown) : undefined;
};

describe("GatewayConnectionService.getPlatformConnectionDetailsByGatewayId", () => {
  test("should return undefined when the gateway no longer exists", async () => {
    // Setup
    const { gatewayConnectionService } = setup();

    // Action
    const details = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId: randomUUID(),
      targetHost: "db.internal",
      targetPort: 5432
    });

    // Assert
    expect(details).toBeUndefined();
  });

  test("should refuse when the org has no gateway CA set, without creating one", async () => {
    // Setup
    const { gatewayConnectionService, addGateway, orgGatewayCaStore } = setup();
    const { orgId, gatewayId } = await addGateway({ relayId: RELAY_ID, withCas: false });

    // Action
    const result = gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: "db.internal",
      targetPort: 5432
    });

    // Assert
    await expect(result).rejects.toThrow(new GatewayConfigNotFoundError(orgId));
    await expect(result).rejects.toBeInstanceOf(GatewayConfigNotFoundError);
    expect(await orgGatewayCaStore.findByOrg(orgId)).toBeNull();
  });

  test("should refuse a gateway with no transport", async () => {
    // Setup
    const { gatewayConnectionService, addGateway } = setup();
    const { gatewayId } = await addGateway();

    // Action
    const result = gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: "db.internal",
      targetPort: 5432
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Gateway does not have a reachable transport configured" })
    );
  });

  test("should name the requested transport when the gateway lacks it", async () => {
    // Setup
    const { gatewayConnectionService, addGateway } = setup();
    const { gatewayId } = await addGateway({ relayId: RELAY_ID });

    // Action
    const result = gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: "db.internal",
      targetPort: 5432,
      transport: GatewayTransport.Direct
    });

    // Assert
    await expect(result).rejects.toThrow("Gateway does not have a direct transport configured");
  });

  test("should mint a five-minute platform certificate naming the target and every allowed port", async () => {
    // Setup
    const { gatewayConnectionService, addGateway, orgGatewayCaService } = setup();
    const { orgId, gatewayId } = await addGateway({ relayId: RELAY_ID });

    // Action
    const details = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: "db.internal",
      targetPort: 5432,
      additionalTargetPorts: [5433, 5432, 0]
    });

    // Assert
    const certificate = new x509.X509Certificate(details!.gateway.clientCertificate);
    const cas = await orgGatewayCaService.getOrgCas(orgId);
    expect(certificate.subject).toBe(`O=${orgId}, OU=gateway-client, CN=platform:${gatewayId}`);
    expect(certificate.issuer).toBe(new x509.X509Certificate(new Uint8Array(cas.gatewayClientCaCertificate)).subject);
    expect(certificate.notAfter.getTime() - certificate.notBefore.getTime()).toBe((5 + 4) * 60 * 1000);
    expect(jsonExtension(certificate, GATEWAY_ROUTING_INFO_OID)).toEqual({
      targetHost: "db.internal",
      targetPort: 5432,
      targetPorts: [5432, 5433]
    });
    expect(jsonExtension(certificate, GATEWAY_ACTOR_OID)).toEqual({ type: "platform" });
  });

  test("should attach relay credentials for a relay gateway", async () => {
    // Setup
    const { gatewayConnectionService, addGateway, relays } = setup();
    const { orgId, gatewayId } = await addGateway({ relayId: RELAY_ID });

    // Action
    const details = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: "db.internal",
      targetPort: 5432
    });

    // Assert
    expect(details).toMatchObject({ gatewayId, relayHost: "relay.test", directAddress: undefined });
    expect(details!.relay?.clientCertificate).toBe(`relay-cert:${gatewayId}`);
    expect(relays.clientRequests).toEqual([
      expect.objectContaining({ relayId: RELAY_ID, orgId, orgName: "acme", gatewayId })
    ]);
  });

  test("should send only the direct address when the direct transport is asked for", async () => {
    // Setup
    const { gatewayConnectionService, addGateway, relays } = setup();
    const { gatewayId } = await addGateway({ relayId: RELAY_ID, directAddress: "gw.internal:8443" });

    // Action
    const details = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: "health-check",
      targetPort: 443,
      transport: GatewayTransport.Direct
    });

    // Assert
    expect(details).toMatchObject({ directAddress: "gw.internal:8443", relayHost: undefined, relay: undefined });
    expect(relays.clientRequests).toHaveLength(0);
  });
});

describe("GatewayConnectionService.getPAMConnectionDetails", () => {
  const pamInput = (gatewayId: string) => ({
    gatewayId,
    sessionId: "session-1",
    accountType: PamAccountType.Postgres,
    host: "db.internal",
    port: 5432,
    actorMetadata: { id: "user-1", type: "user", name: "ada" },
    clientSupportsDirect: true
  });

  test("should mint a certificate for the session's actor, lasting the session's duration", async () => {
    // Setup
    const { gatewayConnectionService, addGateway, relays } = setup();
    const { orgId, gatewayId } = await addGateway({ relayId: RELAY_ID });

    // Action
    const details = await gatewayConnectionService.getPAMConnectionDetails({
      ...pamInput(gatewayId),
      duration: 60 * 60 * 1000
    });

    // Assert
    const certificate = new x509.X509Certificate(details!.gateway.clientCertificate);
    expect(certificate.subject).toBe(`O=${orgId}, OU=gateway-client, CN=user:${gatewayId}`);
    expect(certificate.notAfter.getTime() - certificate.notBefore.getTime()).toBe((60 + 4) * 60 * 1000);
    expect(jsonExtension(certificate, PAM_INFO_OID)).toEqual({ sessionId: "session-1", resourceType: "postgres" });
    expect(jsonExtension(certificate, GATEWAY_ACTOR_OID)).toEqual({ type: "user", id: "user-1", name: "ada" });
    expect(relays.clientRequests[0].duration).toBe(60 * 60 * 1000);
  });

  test("should refuse a direct-only gateway to a client that cannot connect directly", async () => {
    // Setup
    const { gatewayConnectionService, addGateway } = setup();
    const { gatewayId } = await addGateway({ directAddress: "gw.internal:8443" });

    // Action
    const result = gatewayConnectionService.getPAMConnectionDetails({
      ...pamInput(gatewayId),
      clientSupportsDirect: false
    });

    // Assert
    await expect(result).rejects.toThrow(
      "This gateway only supports direct connections. Upgrade the Infisical CLI to connect to it."
    );
  });

  test("should refuse a gateway with no transport", async () => {
    // Setup
    const { gatewayConnectionService, addGateway } = setup();
    const { gatewayId } = await addGateway();

    // Action
    const result = gatewayConnectionService.getPAMConnectionDetails(pamInput(gatewayId));

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Gateway has no configured connection transport" })
    );
  });
});
describe("GatewayConnectionService tunnels", () => {
  test("should run the callback through the tunnel client with the options given", async () => {
    // Setup
    const h = setup();
    const details = FakeGatewayConnectionService.detailsFor("gw-1");

    // Action
    const port = await h.gatewayConnectionService.withProxy(async (proxyPort) => proxyPort, {
      protocol: GatewayProxyProtocol.Tcp,
      ...details
    });

    // Assert
    expect(port).toBe(FakeGatewayConnectionService.proxyPort);
    expect(h.tunnel.proxyRequests).toEqual([{ protocol: GatewayProxyProtocol.Tcp, ...details }]);
  });

  test("should expose the agent client it was built with", () => {
    // Setup
    const h = setup();

    // Action
    const { agent } = h.gatewayConnectionService;

    // Assert
    expect(agent).toBe(h.agent);
  });
});
