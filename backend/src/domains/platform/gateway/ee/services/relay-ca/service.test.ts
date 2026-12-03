import { randomUUID } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { crypto } from "@app/lib/crypto";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { Relay } from "../../models/relay";
import { buildInMemoryGatewayStores } from "../../testing/in-memory-gateway-stores";
import { RelayCaService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/validator/validate-host", () => ({
  verifyHostInputValidity: vi.fn(async ({ host }: { host: string }) => [host])
}));

// ssh-keygen is not on every machine that runs unit tests. The SSH material is opaque to these tests.
vi.mock("@app/lib/ssh", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/ssh")>();
  let sequence = 0;
  return {
    ...actual,
    createSshKeyPair: vi.fn(async () => {
      sequence += 1;
      return { publicKey: `ssh-rsa public-${sequence}`, privateKey: `private-${sequence}` };
    }),
    createSshCert: vi.fn(async ({ keyId, principals }: { keyId: string; principals: string[] }) => ({
      serialNumber: "1",
      signedPublicKey: `cert:${keyId}:${principals.join(",")}`,
      ttl: 60
    }))
  };
});

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";

const setup = () => {
  const memory = buildInMemoryGatewayStores();
  const kms = new FakeKmsCore();
  const relayCaService = new RelayCaService(
    memory.transactionRunner,
    memory.relayStore,
    memory.relayCaStore,
    kms.kmsRootKeyService,
    kms.kmsDataKeyService
  );
  const addRelay = async (input: { name: string; host: string; orgId: string | null }) => {
    const relay = Relay.create(input);
    await memory.relayStore.insert(relay);
    return relay;
  };
  return { ...memory, relayCaService, addRelay };
};

const certificate = (pem: string) => new x509.X509Certificate(pem);

const firstOfChain = (pem: string) =>
  certificate(`${pem.split("-----END CERTIFICATE-----")[0]}-----END CERTIFICATE-----`);

describe("RelayCaService.issueRelayServerCredentials", () => {
  test("should create the instance CAs on first use and sign an instance relay's server certificate with them", async () => {
    // Setup
    const { relayCaService, relayCaStore } = setup();

    // Action
    const credentials = await relayCaService.issueRelayServerCredentials({ host: "relay.example.com", orgId: null });

    // Assert
    const server = certificate(credentials.pki.serverCertificate);
    expect(server.subject).toBe("CN=relay.example.com, O=Infisical, OU=Relay");
    expect(server.issuer).toBe("O=Infisical, CN=Infisical Instance Relay Server CA");
    expect(await relayCaStore.findInstance()).not.toBeNull();
  });

  test("should sign an org relay's server certificate with an org CA chained to the instance org relay CA", async () => {
    // Setup
    const { relayCaService, relayCaStore } = setup();
    const orgId = randomUUID();

    // Action
    const credentials = await relayCaService.issueRelayServerCredentials({ host: "10.0.0.5", orgId });

    // Assert
    const server = certificate(credentials.pki.serverCertificate);
    expect(server.issuer).toBe(`O=${orgId}, CN=Infisical Org Relay Server CA`);
    expect(firstOfChain(credentials.pki.clientCertificateChain).issuer).toBe(
      "O=Infisical, CN=Infisical Organization Relay CA"
    );
    expect(await relayCaStore.findByOrg(orgId)).not.toBeNull();
  });

  test("should store one instance row and one org row when first uses race", async () => {
    // Setup
    const { relayCaService, relayCaStore } = setup();
    const orgId = randomUUID();

    // Action
    const [a, b] = await Promise.all([
      relayCaService.issueRelayServerCredentials({ host: "relay.example.com", orgId }),
      relayCaService.issueRelayServerCredentials({ host: "relay.example.com", orgId })
    ]);

    // Assert
    expect(a.pki.clientCertificateChain).toBe(b.pki.clientCertificateChain);
    expect((relayCaStore.snapshot() as { orgs: unknown[] }).orgs).toHaveLength(1);
    expect(await relayCaStore.findInstance()).not.toBeNull();
  });

  test("should reuse the stored org CAs on the next call", async () => {
    // Setup
    const { relayCaService } = setup();
    const orgId = randomUUID();
    const first = await relayCaService.issueRelayServerCredentials({ host: "relay.example.com", orgId });

    // Action
    const second = await relayCaService.issueRelayServerCredentials({ host: "relay.example.com", orgId });

    // Assert
    expect(second.pki.clientCertificateChain).toBe(first.pki.clientCertificateChain);
    expect(second.ssh.clientCAPublicKey).toBe(first.ssh.clientCAPublicKey);
  });
});

describe("RelayCaService.getCredentialsForGateway", () => {
  test("should refuse an unknown relay name", async () => {
    // Setup
    const { relayCaService } = setup();

    // Action
    const result = relayCaService.getCredentialsForGateway({
      relayName: "missing",
      orgId: randomUUID(),
      gatewayId: randomUUID(),
      gatewayName: "gw"
    });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Relay not found" }));
  });

  test("should prefer the org's relay and name the gateway by id and name", async () => {
    // Setup
    const { relayCaService, addRelay } = setup();
    const orgId = randomUUID();
    const gatewayId = randomUUID();
    await addRelay({ name: "shared", host: "instance.example.com", orgId: null });
    await addRelay({ name: "shared", host: "org.example.com", orgId });

    // Action
    const credentials = await relayCaService.getCredentialsForGateway({
      relayName: "shared",
      orgId,
      gatewayId,
      gatewayName: "gw"
    });

    // Assert
    expect(credentials.relayHost).toBe("org.example.com");
    expect(credentials.clientSshCert).toBe(`cert:client-shared:${gatewayId},gw`);
  });

  test("should fall back to the instance relay and name the gateway by id only", async () => {
    // Setup
    const { relayCaService, addRelay } = setup();
    const gatewayId = randomUUID();
    await addRelay({ name: "shared", host: "instance.example.com", orgId: null });

    // Action
    const credentials = await relayCaService.getCredentialsForGateway({
      relayName: "shared",
      orgId: randomUUID(),
      gatewayId,
      gatewayName: "gw"
    });

    // Assert
    expect(credentials.relayHost).toBe("instance.example.com");
    expect(credentials.clientSshCert).toBe(`cert:client-shared:${gatewayId}`);
  });
});

describe("RelayCaService.getCredentialsForClient", () => {
  test("should refuse an unknown relay", async () => {
    // Setup
    const { relayCaService } = setup();

    // Action
    const result = relayCaService.getCredentialsForClient({
      relayId: randomUUID(),
      orgId: randomUUID(),
      orgName: "acme",
      gatewayId: randomUUID(),
      gatewayName: "gw"
    });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Relay not found" }));
  });

  test("should issue a client certificate naming the org and gateway, signed by the org's client CA", async () => {
    // Setup
    const { relayCaService, addRelay } = setup();
    const orgId = randomUUID();
    const gatewayId = randomUUID();
    const relay = await addRelay({ name: "r1", host: "relay.example.com:8443", orgId });

    // Action
    const credentials = await relayCaService.getCredentialsForClient({
      relayId: relay.id,
      orgId,
      orgName: "acme",
      gatewayId,
      gatewayName: "gw"
    });

    // Assert
    const client = certificate(credentials.clientCertificate);
    expect(client.subject).toBe(`O=acme-${orgId}, OU=relay-client, CN=${gatewayId}`);
    expect(client.issuer).toBe(`O=${orgId}, CN=Infisical Org Relay Client CA`);
    expect(Buffer.from(client.getExtension("1.3.6.1.4.1.12345.100.3")!.value).toString()).toBe('{"name":"gw"}');
    expect(credentials.relayHost).toBe("relay.example.com:8443");
  });

  test("should check the relay host on every call and refuse one the check rejects", async () => {
    // Setup
    const { relayCaService, addRelay } = setup();
    const relay = await addRelay({ name: "r1", host: "localhost", orgId: null });
    const refusal = Object.assign(new Error("Local host IP addresses (localhost) are not allowed."), {
      name: "BadRequest"
    });
    vi.mocked(verifyHostInputValidity).mockRejectedValueOnce(refusal);

    // Action
    const result = relayCaService.getCredentialsForClient({
      relayId: relay.id,
      orgId: PLACEHOLDER_ID,
      orgName: "heartbeat",
      gatewayId: PLACEHOLDER_ID,
      gatewayName: "heartbeat"
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Local host IP addresses (localhost) are not allowed." })
    );
    expect(verifyHostInputValidity).toHaveBeenLastCalledWith({ host: "localhost", isDynamicSecret: false });
  });

  test("should issue an instance relay's certificate from the instance CAs without creating org CAs", async () => {
    // Setup
    const { relayCaService, relayCaStore, addRelay } = setup();
    const relay = await addRelay({ name: "r1", host: "relay.example.com", orgId: null });

    // Action
    const credentials = await relayCaService.getCredentialsForClient({
      relayId: relay.id,
      orgId: PLACEHOLDER_ID,
      orgName: "heartbeat",
      gatewayId: PLACEHOLDER_ID,
      gatewayName: "heartbeat",
      duration: 60 * 1000
    });

    // Assert
    expect(certificate(credentials.clientCertificate).issuer).toBe(
      "O=Infisical, CN=Infisical Instance Relay Client CA"
    );
    expect(await relayCaStore.findByOrg(PLACEHOLDER_ID)).toBeNull();
  });
});
