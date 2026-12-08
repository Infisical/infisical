import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  const hasCol = await knex.schema.hasColumn(TableName.CertificateAuthority, "hasDeleteProtection");
  if (!hasCol) {
    await knex.schema.alterTable(TableName.CertificateAuthority, (t) => {
      t.boolean("hasDeleteProtection").notNullable().defaultTo(false);
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const hasCol = await knex.schema.hasColumn(TableName.CertificateAuthority, "hasDeleteProtection");
  if (hasCol) {
    await knex.schema.alterTable(TableName.CertificateAuthority, (t) => {
      t.dropColumn("hasDeleteProtection");
    });
  }
}
