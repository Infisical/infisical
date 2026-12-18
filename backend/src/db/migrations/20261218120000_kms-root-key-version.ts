import { Knex } from "knex";

import { TableName } from "../schemas";

// Existing rows all hold the instance's only root key, so the defaults describe them. A pod of the previous release
// inserts KEK copies without these columns, and the defaults are right for those too: it only knows root key 1.
// internalRootKeyActivatedAt stays null on existing rows: nothing recorded when root key 1 was generated, and createdAt
// was only added to this table after many instances already had their key.
export async function up(knex: Knex): Promise<void> {
  const hasVersion = await knex.schema.hasColumn(TableName.KmsServerRootConfig, "internalRootKeyVersion");
  const hasStatus = await knex.schema.hasColumn(TableName.KmsServerRootConfig, "internalRootKeyStatus");
  const hasRetiredAt = await knex.schema.hasColumn(TableName.KmsServerRootConfig, "retiredAt");
  const hasActivatedAt = await knex.schema.hasColumn(TableName.KmsServerRootConfig, "internalRootKeyActivatedAt");

  if (!hasVersion || !hasStatus || !hasRetiredAt || !hasActivatedAt) {
    await knex.schema.alterTable(TableName.KmsServerRootConfig, (t) => {
      if (!hasVersion) t.integer("internalRootKeyVersion").notNullable().defaultTo(1);
      if (!hasStatus) t.string("internalRootKeyStatus", 16).notNullable().defaultTo("active");
      if (!hasRetiredAt) t.timestamp("retiredAt");
      if (!hasActivatedAt) t.timestamp("internalRootKeyActivatedAt");
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const hasVersion = await knex.schema.hasColumn(TableName.KmsServerRootConfig, "internalRootKeyVersion");
  const hasStatus = await knex.schema.hasColumn(TableName.KmsServerRootConfig, "internalRootKeyStatus");
  const hasRetiredAt = await knex.schema.hasColumn(TableName.KmsServerRootConfig, "retiredAt");
  const hasActivatedAt = await knex.schema.hasColumn(TableName.KmsServerRootConfig, "internalRootKeyActivatedAt");

  if (hasVersion || hasStatus || hasRetiredAt || hasActivatedAt) {
    await knex.schema.alterTable(TableName.KmsServerRootConfig, (t) => {
      if (hasVersion) t.dropColumn("internalRootKeyVersion");
      if (hasStatus) t.dropColumn("internalRootKeyStatus");
      if (hasRetiredAt) t.dropColumn("retiredAt");
      if (hasActivatedAt) t.dropColumn("internalRootKeyActivatedAt");
    });
  }
}
