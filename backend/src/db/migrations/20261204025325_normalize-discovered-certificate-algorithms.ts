import { Knex } from "knex";

import { TableName } from "../schemas";

const DISCOVERED_SOURCE = "discovered";

const PQC_OID_TO_NAME: Record<string, string> = {
  "2.16.840.1.101.3.4.3.17": "ML-DSA-44",
  "2.16.840.1.101.3.4.3.18": "ML-DSA-65",
  "2.16.840.1.101.3.4.3.19": "ML-DSA-87",
  "2.16.840.1.101.3.4.3.20": "SLH-DSA-SHA2-128s",
  "2.16.840.1.101.3.4.3.21": "SLH-DSA-SHA2-128f",
  "2.16.840.1.101.3.4.3.22": "SLH-DSA-SHA2-192s",
  "2.16.840.1.101.3.4.3.23": "SLH-DSA-SHA2-192f",
  "2.16.840.1.101.3.4.3.24": "SLH-DSA-SHA2-256s",
  "2.16.840.1.101.3.4.3.25": "SLH-DSA-SHA2-256f",
  "2.16.840.1.101.3.4.3.26": "SLH-DSA-SHAKE-128s",
  "2.16.840.1.101.3.4.3.27": "SLH-DSA-SHAKE-128f",
  "2.16.840.1.101.3.4.3.28": "SLH-DSA-SHAKE-192s",
  "2.16.840.1.101.3.4.3.29": "SLH-DSA-SHAKE-192f",
  "2.16.840.1.101.3.4.3.30": "SLH-DSA-SHAKE-256s",
  "2.16.840.1.101.3.4.3.31": "SLH-DSA-SHAKE-256f"
};

const LEGACY_EC_TO_NAME: Record<string, string> = {
  "EC-P-256": "EC_prime256v1",
  "EC-P-384": "EC_secp384r1",
  "EC-P-521": "EC_secp521r1"
};

const BATCH_SIZE = 1000;
const BATCH_STATEMENT_TIMEOUT = "60s";

type TAlgorithmColumn = "keyAlgorithm" | "signatureAlgorithm";

const renameCase = (mapping: Record<string, string>, column: TAlgorithmColumn = "keyAlgorithm") => {
  const entries = Object.entries(mapping);
  return {
    sql: entries.map(() => `WHEN "${column}" = ? THEN ?`).join(" "),
    bindings: entries.flat()
  };
};

const updateInBatches = async (
  knex: Knex,
  column: TAlgorithmColumn,
  setSql: string,
  setBindings: string[],
  whereSql: string,
  whereBindings: string[]
) => {
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const updated = await knex.transaction(async (tx) => {
      await tx.raw(`SET LOCAL statement_timeout = '${BATCH_STATEMENT_TIMEOUT}'`);
      const result = await tx.raw(
        `UPDATE ?? SET "${column}" = ${setSql} WHERE id IN (SELECT id FROM ?? WHERE ${whereSql} LIMIT ${BATCH_SIZE})`,
        [TableName.Certificate, ...setBindings, TableName.Certificate, ...whereBindings]
      );
      return (result as { rowCount: number }).rowCount;
    });
    if (updated < BATCH_SIZE) return;
  }
};

const PQC_OIDS = Object.keys(PQC_OID_TO_NAME);

export async function up(knex: Knex): Promise<void> {
  const hasColumn = await knex.schema.hasColumn(TableName.Certificate, "keyAlgorithm");
  if (!hasColumn) return;

  for await (const column of ["keyAlgorithm", "signatureAlgorithm"] as const) {
    const pqc = renameCase(PQC_OID_TO_NAME, column);
    await updateInBatches(
      knex,
      column,
      `CASE ${pqc.sql} END`,
      pqc.bindings,
      `"${column}" IN (${PQC_OIDS.map(() => "?").join(",")})`,
      PQC_OIDS
    );
  }

  const ec = renameCase(LEGACY_EC_TO_NAME);
  await updateInBatches(
    knex,
    "keyAlgorithm",
    `CASE ${ec.sql} WHEN starts_with("keyAlgorithm", 'RSA-') THEN 'RSA_' || substr("keyAlgorithm", 5) ELSE 'EC_' || substr("keyAlgorithm", 4) END`,
    ec.bindings,
    `"source" = ? AND (starts_with("keyAlgorithm", 'RSA-') OR starts_with("keyAlgorithm", 'EC-'))`,
    [DISCOVERED_SOURCE]
  );
}

export async function down(knex: Knex): Promise<void> {
  const hasColumn = await knex.schema.hasColumn(TableName.Certificate, "keyAlgorithm");
  if (!hasColumn) return;

  const ec = renameCase(Object.fromEntries(Object.entries(LEGACY_EC_TO_NAME).map(([legacy, name]) => [name, legacy])));
  await updateInBatches(
    knex,
    "keyAlgorithm",
    `CASE ${ec.sql} WHEN starts_with("keyAlgorithm", 'RSA_') THEN 'RSA-' || substr("keyAlgorithm", 5) ELSE 'EC-' || substr("keyAlgorithm", 4) END`,
    ec.bindings,
    `"source" = ? AND (starts_with("keyAlgorithm", 'RSA_') OR starts_with("keyAlgorithm", 'EC_'))`,
    [DISCOVERED_SOURCE]
  );
}

const config = { transaction: false };
export { config };
