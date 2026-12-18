import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  const hasExternalKeyId = await knex.schema.hasColumn(
    TableName.CertificateAuthoritySecret,
    "postQuantumExternalKeyId"
  );
  const hasHsmKeyId = await knex.schema.hasColumn(TableName.CertificateAuthoritySecret, "postQuantumHsmKeyId");
  if (hasExternalKeyId && hasHsmKeyId) return;

  await knex.schema.alterTable(TableName.CertificateAuthoritySecret, (t) => {
    if (!hasExternalKeyId) t.string("postQuantumExternalKeyId", 512).nullable();
    if (!hasHsmKeyId) t.string("postQuantumHsmKeyId", 256).nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  const hasExternalKeyId = await knex.schema.hasColumn(
    TableName.CertificateAuthoritySecret,
    "postQuantumExternalKeyId"
  );
  const hasHsmKeyId = await knex.schema.hasColumn(TableName.CertificateAuthoritySecret, "postQuantumHsmKeyId");
  if (!hasExternalKeyId && !hasHsmKeyId) return;

  await knex.schema.alterTable(TableName.CertificateAuthoritySecret, (t) => {
    if (hasExternalKeyId) t.dropColumn("postQuantumExternalKeyId");
    if (hasHsmKeyId) t.dropColumn("postQuantumHsmKeyId");
  });
}
