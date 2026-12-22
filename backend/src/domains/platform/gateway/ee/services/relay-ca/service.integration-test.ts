import * as x509 from "@peculiar/x509";
import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { crypto } from "@app/lib/crypto";

import { GATEWAY_LOCK_IDS, PostgresGatewayLocks } from "../../data-access/gateway-locks";
import { GatewayPoolStore } from "../../data-access/gateway-pool-store";
import { GatewayStore } from "../../data-access/gateway-store";
import { InstanceRelayCaStore } from "../../data-access/instance-relay-ca-store";
import { OrgGatewayCaStore } from "../../data-access/org-gateway-ca-store";
import { OrgRelayCaStore } from "../../data-access/org-relay-ca-store";
import { RelayStore } from "../../data-access/relay-store";
import { FakeHostValidationClient } from "../../testing/fake-host-validation-client";
import { TGatewayStores } from "../dependencies";
import { decryptInstanceRelayCaSet } from "./relay-pki";
import { RelayCaService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

// ssh-keygen is not on every machine that runs this suite. The SSH material is opaque to this test.
vi.mock("@app/lib/ssh", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/ssh")>();
  let sequence = 0;
  return {
    ...actual,
    createSshKeyPair: vi.fn(async () => {
      sequence += 1;
      return { publicKey: `ssh-rsa public-${sequence}`, privateKey: `private-${sequence}` };
    }),
    createSshCert: vi.fn(async ({ keyId }: { keyId: string }) => ({
      serialNumber: "1",
      signedPublicKey: `cert:${keyId}`,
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

const waitForAdvisoryWaiters = async (db: Knex, key: number, count: number) => {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const waiting: { rows: unknown[] } = await db.raw(
      `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = (?::bigint & x'ffffffff'::bigint)`,
      [key]
    );
    if (waiting.rows.length >= count) return;
  }
  throw new Error(`Fewer than ${count} sessions waited on advisory lock ${key}`);
};

const splitChain = (pem: string) =>
  pem
    .split("-----END CERTIFICATE-----")
    .filter((part) => part.includes("-----BEGIN CERTIFICATE-----"))
    .map((part) => new x509.X509Certificate(`${part.trim()}\n-----END CERTIFICATE-----`));

describe("RelayCaService first use", () => {
  // The instance CA is one row for the whole instance, so this file needs a private database.
  const h = setupIntegration({ freshDatabase: true });

  const buildService = () => {
    const transactionRunner = new TransactionRunner<TGatewayStores>(h.db, (trx) => {
      const connection = singleStoreConnection(trx);
      return {
        gatewayStore: new GatewayStore(connection),
        orgGatewayCaStore: new OrgGatewayCaStore(connection),
        gatewayPoolStore: new GatewayPoolStore(connection),
        relayStore: new RelayStore(connection),
        instanceRelayCaStore: new InstanceRelayCaStore(connection),
        orgRelayCaStore: new OrgRelayCaStore(connection),
        gatewayLocks: new PostgresGatewayLocks(trx)
      };
    });
    const connection = poolStoreConnection(h.db, () => h.db);
    const instanceRelayCaStore = new InstanceRelayCaStore(connection);
    const kms = new FakeKmsCore();
    const relayCaService = new RelayCaService(
      transactionRunner,
      new RelayStore(connection),
      instanceRelayCaStore,
      new OrgRelayCaStore(connection),
      kms.kmsRootKeyService,
      kms.kmsDataKeyService,
      new FakeHostValidationClient()
    );
    return { relayCaService, instanceRelayCaStore, kms };
  };

  test("should store one instance row and one org row when two first uses race", async () => {
    // Setup
    await h.db(TableName.InstanceRelayConfig).delete();
    const { relayCaService, instanceRelayCaStore, kms } = buildService();
    const org = await h.factories.organization();
    let calls!: Promise<Awaited<ReturnType<typeof relayCaService.issueRelayServerCredentials>>[]>;

    // Action
    await h.db.transaction(async (trx) => {
      await new PostgresGatewayLocks(trx).instanceRelayCaInit();
      calls = Promise.all([
        relayCaService.issueRelayServerCredentials({ host: "relay.example.com", orgId: org.id }),
        relayCaService.issueRelayServerCredentials({ host: "relay.example.com", orgId: org.id })
      ]);
      await waitForAdvisoryWaiters(h.db, GATEWAY_LOCK_IDS.instanceRelayCaInit(), 2);
    });
    const [first, second] = await calls;

    // Assert
    expect(await h.db(TableName.InstanceRelayConfig)).toHaveLength(1);
    expect(await h.db(TableName.OrgRelayConfig).where({ orgId: org.id })).toHaveLength(1);
    expect(second.pki.clientCertificateChain).toBe(first.pki.clientCertificateChain);
    const storedInstance = await decryptInstanceRelayCaSet(
      (await instanceRelayCaStore.find())!,
      kms.kmsRootKeyService.decryptWithRootKey()
    );
    const instanceOrgRelayCa = new x509.X509Certificate(storedInstance.orgRelayPkiCaCertificate);
    const [orgClientCa, chainedOrgRelayCa] = splitChain(first.pki.clientCertificateChain);
    expect(chainedOrgRelayCa.serialNumber).toBe(instanceOrgRelayCa.serialNumber);
    expect(await orgClientCa.verify({ publicKey: instanceOrgRelayCa.publicKey, signatureOnly: true })).toBe(true);
    const later = await relayCaService.issueRelayServerCredentials({ host: "relay.example.com", orgId: org.id });
    expect(later.pki.clientCertificateChain).toBe(first.pki.clientCertificateChain);
  });
});
