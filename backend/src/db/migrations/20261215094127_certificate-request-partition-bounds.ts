import { Knex } from "knex";

import { TableName } from "../schemas";
import { dropConstraintIfExists } from "./utils/dropConstraintIfExists";

const V7_ID_CHECK = "certificate_requests_v7_id_matches_created_at";
const ALTER_LOCK_TIMEOUT = 10 * 1000;

const hasV7IdCheck = async (knex: Knex) => {
  const { rows } = await knex.raw<{ rows: unknown[] }>(
    `SELECT 1 FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?`,
    [TableName.CertificateRequests, V7_ID_CHECK]
  );
  return rows.length > 0;
};

export async function up(knex: Knex): Promise<void> {
  if (await hasV7IdCheck(knex)) return;
  await knex.raw(`SET LOCAL lock_timeout = ${ALTER_LOCK_TIMEOUT}`);
  await knex.raw(
    `ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (
      substr(id::text, 15, 1) <> '7'
      OR ('x' || substr(replace(id::text, '-', ''), 1, 12))::bit(48)::bigint = floor(extract(epoch FROM "createdAt") * 1000)::bigint
    ) NOT VALID`,
    [TableName.CertificateRequests, V7_ID_CHECK]
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`SET LOCAL lock_timeout = ${ALTER_LOCK_TIMEOUT}`);
  await dropConstraintIfExists(TableName.CertificateRequests, V7_ID_CHECK, knex);
}
