/* eslint-disable no-await-in-loop */
import { Knex } from "knex";

import { TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { initLogger } from "@app/lib/logger";

import { TableName } from "../schemas";
import { getMigrationEnvConfig } from "./utils/env-config";
import { createCircularCache } from "./utils/ring-buffer";
import { getMigrationEncryptionServices } from "./utils/services";

const ACME_CA_TYPE = "acme";
const BATCH_SIZE = 500;
const BATCH_STATEMENT_TIMEOUT = "60s";
const MAX_PASSES = 3;

type TAcmeCredentials = {
  accountKey?: string;
  eabHmacKey?: string;
};

type TAcmeCaRow = {
  id: string;
  credentials: Buffer | null;
  configuration: Record<string, unknown> | null;
  configurationDigest: string | null;
  projectId: string;
  deleteAfter: Date | null;
};

type TAcmeCaUpdate = {
  row: TAcmeCaRow;
  changes: { credentials?: Buffer | null; configuration?: string };
};

type TProjectCiphers = {
  encryptor: Awaited<ReturnType<TKmsKeyService["encryptWithKmsKey"]>>;
  decryptor: Awaited<ReturnType<TKmsKeyService["decryptWithKmsKey"]>>;
};

const createProjectCipherLookup = (knex: Knex) => {
  const cache = createCircularCache<TProjectCiphers>(25);
  let services: Awaited<ReturnType<typeof getMigrationEncryptionServices>> | undefined;

  return async (projectId: string): Promise<TProjectCiphers> => {
    const cached = cache.getItem(projectId);
    if (cached) return cached;

    if (!services) {
      initLogger();
      services = await getMigrationEncryptionServices({ envConfig: await getMigrationEnvConfig(knex), db: knex });
    }
    const { kmsDataKeyService, kmsKeyService } = services;
    const kmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(projectId);
    const ciphers: TProjectCiphers = {
      encryptor: await kmsKeyService.encryptWithKmsKey({ kmsId }),
      decryptor: await kmsKeyService.decryptWithKmsKey({ kmsId })
    };
    cache.push(projectId, ciphers);
    return ciphers;
  };
};

const findAcmeCaBatch = (knex: Knex, lastId: string | undefined, hasEabHmacKey: boolean) => {
  const query = knex(TableName.ExternalCertificateAuthority)
    .join(
      TableName.CertificateAuthority,
      `${TableName.ExternalCertificateAuthority}.caId`,
      `${TableName.CertificateAuthority}.id`
    )
    .join(TableName.Project, `${TableName.CertificateAuthority}.projectId`, `${TableName.Project}.id`)
    .where(`${TableName.ExternalCertificateAuthority}.type`, ACME_CA_TYPE)
    .orderBy(`${TableName.ExternalCertificateAuthority}.id`)
    .limit(BATCH_SIZE)
    .select<TAcmeCaRow[]>(
      knex.ref("id").withSchema(TableName.ExternalCertificateAuthority),
      knex.ref("credentials").withSchema(TableName.ExternalCertificateAuthority),
      knex.ref("configuration").withSchema(TableName.ExternalCertificateAuthority),
      knex.raw(`encode(sha256(convert_to(??::text, 'UTF8')), 'hex') as "configurationDigest"`, [
        `${TableName.ExternalCertificateAuthority}.configuration`
      ]),
      knex.ref("projectId").withSchema(TableName.CertificateAuthority),
      knex.ref("deleteAfter").withSchema(TableName.Project)
    );
  if (lastId) void query.where(`${TableName.ExternalCertificateAuthority}.id`, ">", lastId);
  if (hasEabHmacKey) {
    void query.whereRaw(`??::text like '%"eabHmacKey"%'`, [`${TableName.ExternalCertificateAuthority}.configuration`]);
  } else {
    void query.whereNotNull(`${TableName.ExternalCertificateAuthority}.credentials`);
  }
  return query;
};

const decryptCredentials = async (ciphers: TProjectCiphers, credentials: Buffer | null): Promise<TAcmeCredentials> =>
  credentials
    ? (JSON.parse((await ciphers.decryptor({ cipherTextBlob: credentials })).toString("utf8")) as TAcmeCredentials)
    : {};

const encryptCredentials = async (ciphers: TProjectCiphers, credentials: TAcmeCredentials) =>
  (await ciphers.encryptor({ plainText: Buffer.from(JSON.stringify(credentials)) })).cipherTextBlob;

const saveAcmeCaUpdates = (knex: Knex, updates: TAcmeCaUpdate[]) =>
  knex.transaction(async (tx) => {
    await tx.raw(`SET LOCAL statement_timeout = '${BATCH_STATEMENT_TIMEOUT}'`);
    let missed = 0;
    for (const { row, changes } of updates) {
      const query = tx(TableName.ExternalCertificateAuthority)
        .where({ id: row.id })
        .whereRaw(`encode(sha256(convert_to(configuration::text, 'UTF8')), 'hex') is not distinct from ?`, [
          row.configurationDigest
        ]);
      if (row.credentials) void query.where({ credentials: row.credentials });
      else void query.whereNull("credentials");
      if ((await query.update(changes)) === 0) missed += 1;
    }
    return missed;
  });

const runPasses = async (
  knex: Knex,
  hasEabHmacKey: boolean,
  toUpdate: (row: TAcmeCaRow) => Promise<TAcmeCaUpdate["changes"] | undefined>
) => {
  for (let pass = 1; ; pass += 1) {
    let missed = 0;
    let lastId: string | undefined;
    for (;;) {
      const rows = await findAcmeCaBatch(knex, lastId, hasEabHmacKey);
      if (rows.length === 0) break;
      lastId = rows[rows.length - 1].id;

      const updates: TAcmeCaUpdate[] = [];
      for (const row of rows) {
        const changes = await toUpdate(row);
        if (changes) updates.push({ row, changes });
      }
      if (updates.length) missed += await saveAcmeCaUpdates(knex, updates);
    }
    if (missed === 0) return;
    if (pass >= MAX_PASSES) {
      throw new Error(
        `${missed} ACME certificate authorities were still changing after ${MAX_PASSES} attempts of the EAB key migration. Restart to run it again.`
      );
    }
  }
};

export async function up(knex: Knex): Promise<void> {
  const getProjectCiphers = createProjectCipherLookup(knex);

  await runPasses(knex, true, async (row) => {
    if (!row.configuration || !("eabHmacKey" in row.configuration)) return undefined;
    const { eabHmacKey, ...configuration } = row.configuration;
    let { credentials } = row;
    if (typeof eabHmacKey === "string" && eabHmacKey && !row.deleteAfter) {
      const ciphers = await getProjectCiphers(row.projectId);
      credentials = await encryptCredentials(ciphers, {
        ...(await decryptCredentials(ciphers, credentials)),
        eabHmacKey
      });
    }
    return { credentials, configuration: JSON.stringify(configuration) };
  });
}

export async function down(knex: Knex): Promise<void> {
  const getProjectCiphers = createProjectCipherLookup(knex);

  await runPasses(knex, false, async (row) => {
    if (!row.credentials || row.deleteAfter) return undefined;
    const ciphers = await getProjectCiphers(row.projectId);
    const { accountKey, eabHmacKey } = await decryptCredentials(ciphers, row.credentials);
    if (!eabHmacKey && accountKey) return undefined;
    return {
      credentials: accountKey ? await encryptCredentials(ciphers, { accountKey }) : null,
      ...(eabHmacKey &&
        !row.configuration?.eabHmacKey && { configuration: JSON.stringify({ ...row.configuration, eabHmacKey }) })
    };
  });
}

const config = { transaction: false };
export { config };
