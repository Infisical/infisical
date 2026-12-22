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

type TAcmeCredentials = {
  accountKey?: string;
  eabHmacKey?: string;
};

type TAcmeCaRow = {
  id: string;
  credentials: Buffer | null;
  configuration: Record<string, unknown> | null;
  projectId: string;
  deleteAfter: Date | null;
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
    .forUpdate(TableName.ExternalCertificateAuthority)
    .select(
      knex.ref("id").withSchema(TableName.ExternalCertificateAuthority),
      knex.ref("credentials").withSchema(TableName.ExternalCertificateAuthority),
      knex.ref("configuration").withSchema(TableName.ExternalCertificateAuthority),
      knex.ref("projectId").withSchema(TableName.CertificateAuthority),
      knex.ref("deleteAfter").withSchema(TableName.Project)
    );
  if (lastId) void query.where(`${TableName.ExternalCertificateAuthority}.id`, ">", lastId);
  if (hasEabHmacKey) {
    void query.whereRaw(`??::text like '%"eabHmacKey"%'`, [`${TableName.ExternalCertificateAuthority}.configuration`]);
  } else {
    void query.whereNotNull(`${TableName.ExternalCertificateAuthority}.credentials`);
  }
  return query as Promise<TAcmeCaRow[]>;
};

const decryptCredentials = async (ciphers: TProjectCiphers, credentials: Buffer | null): Promise<TAcmeCredentials> =>
  credentials
    ? (JSON.parse((await ciphers.decryptor({ cipherTextBlob: credentials })).toString("utf8")) as TAcmeCredentials)
    : {};

const encryptCredentials = async (ciphers: TProjectCiphers, credentials: TAcmeCredentials) =>
  (await ciphers.encryptor({ plainText: Buffer.from(JSON.stringify(credentials)) })).cipherTextBlob;

export async function up(knex: Knex): Promise<void> {
  const getProjectCiphers = createProjectCipherLookup(knex);

  let lastId: string | undefined;
  for (;;) {
    const rows = await findAcmeCaBatch(knex, lastId, true);
    if (rows.length === 0) break;
    lastId = rows[rows.length - 1].id;

    for (const row of rows) {
      if (row.configuration && "eabHmacKey" in row.configuration) {
        const { eabHmacKey, ...configuration } = row.configuration;
        let { credentials } = row;
        if (typeof eabHmacKey === "string" && eabHmacKey && !row.deleteAfter) {
          const ciphers = await getProjectCiphers(row.projectId);
          credentials = await encryptCredentials(ciphers, {
            ...(await decryptCredentials(ciphers, credentials)),
            eabHmacKey
          });
        }

        await knex(TableName.ExternalCertificateAuthority)
          .where({ id: row.id })
          .update({ credentials, configuration: JSON.stringify(configuration) });
      }
    }
  }
}

export async function down(knex: Knex): Promise<void> {
  const getProjectCiphers = createProjectCipherLookup(knex);

  let lastId: string | undefined;
  for (;;) {
    const rows = await findAcmeCaBatch(knex, lastId, false);
    if (rows.length === 0) break;
    lastId = rows[rows.length - 1].id;

    for (const row of rows) {
      if (row.credentials && !row.deleteAfter) {
        const ciphers = await getProjectCiphers(row.projectId);
        const { accountKey, eabHmacKey } = await decryptCredentials(ciphers, row.credentials);
        if (eabHmacKey || !accountKey) {
          await knex(TableName.ExternalCertificateAuthority)
            .where({ id: row.id })
            .update({
              credentials: accountKey ? await encryptCredentials(ciphers, { accountKey }) : null,
              ...(eabHmacKey && { configuration: JSON.stringify({ ...row.configuration, eabHmacKey }) })
            });
        }
      }
    }
  }
}
