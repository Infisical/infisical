import { randomUUID } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { ReadFrom } from "@app/domains/lib/data-access";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";

import { buildInMemoryGatewayStores } from "../../testing/in-memory-gateway-stores";
import { OrgGatewayCaService } from "./service";

const setup = () => {
  const memory = buildInMemoryGatewayStores();
  const kms = new FakeKmsCore();
  const orgGatewayCaService = new OrgGatewayCaService(
    memory.transactionRunner,
    memory.orgGatewayCaStore,
    kms.kmsDataKeyService
  );
  return { ...memory, orgGatewayCaService };
};

describe("OrgGatewayCaService.getOrgCas", () => {
  test("should create a root, server and client CA for the org on first use", async () => {
    // Setup
    const { orgGatewayCaService } = setup();
    const orgId = randomUUID();

    // Action
    const cas = await orgGatewayCaService.getOrgCas(orgId);

    // Assert
    const root = new x509.X509Certificate(new Uint8Array(cas.rootGatewayCaCertificate));
    const server = new x509.X509Certificate(new Uint8Array(cas.gatewayServerCaCertificate));
    const client = new x509.X509Certificate(new Uint8Array(cas.gatewayClientCaCertificate));
    expect(root.subject).toBe(`O=${orgId}, CN=Infisical Gateway Root CA`);
    expect([server.issuer, client.issuer]).toEqual([root.subject, root.subject]);
    expect(cas.gatewayServerCaCertificateChain.toString()).toBe(root.toString("pem"));
  });

  test("should return the stored set on the next call", async () => {
    // Setup
    const { orgGatewayCaService } = setup();
    const orgId = randomUUID();
    const first = await orgGatewayCaService.getOrgCas(orgId);

    // Action
    const second = await orgGatewayCaService.getOrgCas(orgId);

    // Assert
    expect(second).toEqual(first);
  });

  test("should look for a stored set on the primary", async () => {
    // Setup
    const { orgGatewayCaService, orgGatewayCaStore } = setup();
    const orgId = randomUUID();
    await orgGatewayCaService.getOrgCas(orgId);
    const findByOrg = vi.spyOn(orgGatewayCaStore, "findByOrg");

    // Action
    await orgGatewayCaService.getOrgCas(orgId);

    // Assert
    expect(findByOrg).toHaveBeenCalledExactlyOnceWith(orgId, { readFrom: ReadFrom.Primary });
  });

  test("should store one set when two first uses race", async () => {
    // Setup
    const { orgGatewayCaService, orgGatewayCaStore } = setup();
    const orgId = randomUUID();

    // Action
    const [a, b] = await Promise.all([orgGatewayCaService.getOrgCas(orgId), orgGatewayCaService.getOrgCas(orgId)]);

    // Assert
    expect(a).toEqual(b);
    const stored = await orgGatewayCaStore.findByOrg(orgId);
    expect(stored).not.toBeNull();
  });
});

describe("OrgGatewayCaService.findOrgCas", () => {
  test("should return null and create nothing when the org has no CA set", async () => {
    // Setup
    const { orgGatewayCaService, orgGatewayCaStore } = setup();
    const orgId = randomUUID();

    // Action
    const found = await orgGatewayCaService.findOrgCas(orgId);

    // Assert
    expect(found).toBeNull();
    expect(await orgGatewayCaStore.findByOrg(orgId)).toBeNull();
  });

  test("should decrypt only what client certificate issuance needs from the set getOrgCas stored", async () => {
    // Setup
    const { orgGatewayCaService } = setup();
    const orgId = randomUUID();
    const created = await orgGatewayCaService.getOrgCas(orgId);

    // Action
    const found = await orgGatewayCaService.findOrgCas(orgId);

    // Assert
    expect(await found?.decryptForClientIssuance()).toEqual({
      rootGatewayCaCertificate: created.rootGatewayCaCertificate,
      gatewayServerCaCertificate: created.gatewayServerCaCertificate,
      gatewayClientCaCertificate: created.gatewayClientCaCertificate,
      gatewayClientCaPrivateKey: created.gatewayClientCaPrivateKey
    });
  });
});
