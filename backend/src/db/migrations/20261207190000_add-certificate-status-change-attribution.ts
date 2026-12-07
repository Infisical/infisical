import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  // Adding a nullable column without a default changes only the catalog, but it still waits for an exclusive lock on
  // each table, which every issuance, renewal and revocation takes. Fail and retry the deploy rather than queue that
  // traffic behind a long-running transaction.
  await knex.raw("SET LOCAL lock_timeout = '10s'");

  if (!(await knex.schema.hasColumn(TableName.Certificate, "revokedVia"))) {
    await knex.schema.alterTable(TableName.Certificate, (t) => {
      t.string("revokedByActorType").nullable();
      t.uuid("revokedByActorId").nullable();
      t.string("revokedByActorName").nullable();
      t.string("revokedVia").nullable();
      t.string("deletedByActorName").nullable();
      t.string("deletedVia").nullable();
    });
  }

  if (!(await knex.schema.hasColumn(TableName.CertificateRequests, "requestedVia"))) {
    await knex.schema.alterTable(TableName.CertificateRequests, (t) => {
      t.string("requestedByActorType").nullable();
      t.uuid("requestedByActorId").nullable();
      t.string("requestedByActorName").nullable();
      t.string("requestedVia").nullable();
    });
  }

  // A code signing revocation that waits for DigiCert's approval completes later, so it keeps who asked for it.
  if (!(await knex.schema.hasColumn(TableName.PkiSignerCertificateRevocations, "requestedVia"))) {
    await knex.schema.alterTable(TableName.PkiSignerCertificateRevocations, (t) => {
      t.string("requestedByActorType").nullable();
      t.uuid("requestedByActorId").nullable();
      t.string("requestedByActorName").nullable();
      t.string("requestedVia").nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw("SET LOCAL lock_timeout = '10s'");

  if (await knex.schema.hasColumn(TableName.PkiSignerCertificateRevocations, "requestedVia")) {
    await knex.schema.alterTable(TableName.PkiSignerCertificateRevocations, (t) => {
      t.dropColumn("requestedByActorType");
      t.dropColumn("requestedByActorId");
      t.dropColumn("requestedByActorName");
      t.dropColumn("requestedVia");
    });
  }

  if (await knex.schema.hasColumn(TableName.CertificateRequests, "requestedVia")) {
    await knex.schema.alterTable(TableName.CertificateRequests, (t) => {
      t.dropColumn("requestedByActorType");
      t.dropColumn("requestedByActorId");
      t.dropColumn("requestedByActorName");
      t.dropColumn("requestedVia");
    });
  }

  if (await knex.schema.hasColumn(TableName.Certificate, "revokedVia")) {
    await knex.schema.alterTable(TableName.Certificate, (t) => {
      t.dropColumn("revokedByActorType");
      t.dropColumn("revokedByActorId");
      t.dropColumn("revokedByActorName");
      t.dropColumn("revokedVia");
      t.dropColumn("deletedByActorName");
      t.dropColumn("deletedVia");
    });
  }
}
