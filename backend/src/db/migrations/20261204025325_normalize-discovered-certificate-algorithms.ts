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

const renameCase = (mapping: Record<string, string>) => {
  const entries = Object.entries(mapping);
  return {
    sql: entries.map(() => `WHEN "keyAlgorithm" = ? THEN ?`).join(" "),
    bindings: entries.flat()
  };
};

export async function up(knex: Knex): Promise<void> {
  const hasColumn = await knex.schema.hasColumn(TableName.Certificate, "keyAlgorithm");
  if (!hasColumn) return;

  const pqc = renameCase(PQC_OID_TO_NAME);
  await knex.raw(
    `UPDATE ?? SET "keyAlgorithm" = CASE ${pqc.sql} END WHERE "keyAlgorithm" IN (${Object.keys(PQC_OID_TO_NAME)
      .map(() => "?")
      .join(",")})`,
    [TableName.Certificate, ...pqc.bindings, ...Object.keys(PQC_OID_TO_NAME)]
  );

  const ec = renameCase(LEGACY_EC_TO_NAME);
  await knex.raw(
    `UPDATE ?? SET "keyAlgorithm" = CASE
      ${ec.sql}
      WHEN starts_with("keyAlgorithm", 'RSA-') THEN 'RSA_' || substr("keyAlgorithm", 5)
      ELSE 'EC_' || substr("keyAlgorithm", 4)
    END
    WHERE "source" = ? AND (starts_with("keyAlgorithm", 'RSA-') OR starts_with("keyAlgorithm", 'EC-'))`,
    [TableName.Certificate, ...ec.bindings, DISCOVERED_SOURCE]
  );
}

export async function down(knex: Knex): Promise<void> {
  const hasColumn = await knex.schema.hasColumn(TableName.Certificate, "keyAlgorithm");
  if (!hasColumn) return;

  const ec = renameCase(Object.fromEntries(Object.entries(LEGACY_EC_TO_NAME).map(([legacy, name]) => [name, legacy])));
  await knex.raw(
    `UPDATE ?? SET "keyAlgorithm" = CASE
      ${ec.sql}
      WHEN starts_with("keyAlgorithm", 'RSA_') THEN 'RSA-' || substr("keyAlgorithm", 5)
      ELSE 'EC-' || substr("keyAlgorithm", 4)
    END
    WHERE "source" = ? AND (starts_with("keyAlgorithm", 'RSA_') OR starts_with("keyAlgorithm", 'EC_'))`,
    [TableName.Certificate, ...ec.bindings, DISCOVERED_SOURCE]
  );
}
