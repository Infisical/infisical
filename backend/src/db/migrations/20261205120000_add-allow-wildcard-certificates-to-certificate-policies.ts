import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.PkiCertificatePolicy, "allowWildcardCertificates"))) {
    await knex.schema.alterTable(TableName.PkiCertificatePolicy, (t) => {
      t.boolean("allowWildcardCertificates").notNullable().defaultTo(true);
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.PkiCertificatePolicy, "allowWildcardCertificates")) {
    await knex.schema.alterTable(TableName.PkiCertificatePolicy, (t) => {
      t.dropColumn("allowWildcardCertificates");
    });
  }
}
