import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KMIP_LOCK_IDS, PostgresKmipLocks } from "../../data-access/kmip-locks";
import { KmipServerCertificateTtl } from "../../models/kmip-server-certificate-ttl";
import { buildOrgKmipCaRow } from "../../testing/org-kmip-ca-row-fixture";
import { buildPostgresKmipStores } from "../../testing/postgres-kmip-stores";
import { issueKmipClientCertificate, issueKmipServerCertificate } from "../helpers/kmip-certificate";
import { OrgKmipCaService } from "./service";

// Polls pg_locks until `count` sessions wait on the advisory key, so the test knows the callers are blocked on it
// rather than guessing with a sleep. Fails when they never wait.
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

describe("OrgKmipCaService.getOrgCas", () => {
  const h = setupIntegration();

  const buildService = () => {
    const { transactionRunner, orgKmipCaStore } = buildPostgresKmipStores(h.db);
    const { kmsDataKeyService } = new FakeKmsCore();
    return {
      kmsDataKeyService,
      orgKmipCaService: new OrgKmipCaService(transactionRunner, orgKmipCaStore, kmsDataKeyService)
    };
  };

  test("should store one CA set and hand both callers the same CAs when two first uses race", async () => {
    // Setup
    const { orgKmipCaService } = buildService();
    const org = await h.factories.organization();
    let calls!: Promise<Awaited<ReturnType<typeof orgKmipCaService.getOrgCas>>[]>;

    // Action
    await h.db.transaction(async (trx) => {
      await new PostgresKmipLocks(trx).orgKmipCaInit(org.id);
      calls = Promise.all([orgKmipCaService.getOrgCas(org.id), orgKmipCaService.getOrgCas(org.id)]);
      await waitForAdvisoryWaiters(h.db, KMIP_LOCK_IDS.orgKmipCaInit(org.id), 2);
    });
    const [first, second] = await calls;

    // Assert
    expect(await h.db(TableName.KmipOrgConfig).where({ orgId: org.id })).toHaveLength(1);
    expect(second.serverCa.trustChain()).toBe(first.serverCa.trustChain());
    expect(second.clientCa.trustChain()).toBe(first.clientCa.trustChain());
  });

  test("should decrypt and sign with a row another release stored, and leave it as it was", async () => {
    // Setup
    const { orgKmipCaService, kmsDataKeyService } = buildService();
    const org = await h.factories.organization();
    const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: org.id
    });
    const row = await buildOrgKmipCaRow(org.id, (plainText) => encryptor({ plainText }).cipherTextBlob);
    await h.db(TableName.KmipOrgConfig).insert(row);

    // Action
    const cas = await orgKmipCaService.getOrgCas(org.id);
    const client = await issueKmipClientCertificate({
      ...cas,
      clientId: "client-id",
      projectId: "project-id",
      ttl: "1d",
      keyAlgorithm: CertKeyAlgorithm.RSA_2048
    });
    const server = await issueKmipServerCertificate({
      ...cas,
      hostnamesOrIps: "localhost",
      ttl: KmipServerCertificateTtl.create("1d")
    });

    // Assert
    expect(await client.certificate.verify({ publicKey: cas.clientCa.certificate.publicKey })).toBe(true);
    expect(await server.certificate.verify({ publicKey: cas.serverCa.certificate.publicKey })).toBe(true);
    expect(await h.db(TableName.KmipOrgConfig).where({ orgId: org.id })).toEqual([row]);
  });
});
