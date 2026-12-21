import { Knex } from "knex";

import { TableName } from "../schemas";

// kms_key_versions got an updatedAt trigger but no updatedAt column, and kept the trigger when it was renamed
// internal_kms_key_version, so every UPDATE of it fails. Nothing updated the table until root key re-encryption.
const TRIGGER = "kms_key_versions_updatedAt";

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`DROP TRIGGER IF EXISTS ?? ON ??`, [TRIGGER, TableName.InternalKmsKeyVersion]);
}

// Left dropped on rollback: the trigger only ever made an UPDATE fail, and the previous release never updates the table.
export async function down(): Promise<void> {}
