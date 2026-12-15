import { Knex } from "knex";

import { TableName } from "../schemas";

// Adding a nullable column without a default changes only the catalog, but it still waits for an exclusive lock on the
// table, which every issuance, renewal and revocation takes. Each table is altered in its own transaction, so no table
// stays locked while the next one waits, and the deploy fails and retries rather than queue that traffic behind a
// long-running transaction. A SET LOCAL outside a transaction does nothing, hence one per transaction.
const ALTER_LOCK_TIMEOUT = 10 * 1000;

const alterWithLockTimeout = (knex: Knex, alter: (tx: Knex.Transaction) => Promise<void>) =>
  knex.transaction(async (tx) => {
    await tx.raw(`SET LOCAL lock_timeout = ${ALTER_LOCK_TIMEOUT}`);
    await alter(tx);
  });

export async function up(knex: Knex): Promise<void> {
  await alterWithLockTimeout(knex, async (tx) => {
    if (await tx.schema.hasColumn(TableName.Certificate, "revokedVia")) return;
    await tx.schema.alterTable(TableName.Certificate, (t) => {
      t.string("revokedByActorType").nullable();
      t.uuid("revokedByActorId").nullable();
      t.string("revokedByActorName").nullable();
      t.string("revokedVia").nullable();
      t.string("deletedByActorName").nullable();
      t.string("deletedVia").nullable();
    });
  });

  await alterWithLockTimeout(knex, async (tx) => {
    if (await tx.schema.hasColumn(TableName.CertificateRequests, "requestedVia")) return;
    await tx.schema.alterTable(TableName.CertificateRequests, (t) => {
      t.string("requestedByActorType").nullable();
      t.uuid("requestedByActorId").nullable();
      t.string("requestedByActorName").nullable();
      t.string("requestedVia").nullable();
    });
  });

  // A code signing revocation that waits for DigiCert's approval completes later, so it keeps who asked for it.
  await alterWithLockTimeout(knex, async (tx) => {
    if (await tx.schema.hasColumn(TableName.PkiSignerCertificateRevocations, "requestedVia")) return;
    await tx.schema.alterTable(TableName.PkiSignerCertificateRevocations, (t) => {
      t.string("requestedByActorType").nullable();
      t.uuid("requestedByActorId").nullable();
      t.string("requestedByActorName").nullable();
      t.string("requestedVia").nullable();
    });
  });
}

export async function down(knex: Knex): Promise<void> {
  await alterWithLockTimeout(knex, async (tx) => {
    if (!(await tx.schema.hasColumn(TableName.PkiSignerCertificateRevocations, "requestedVia"))) return;
    await tx.schema.alterTable(TableName.PkiSignerCertificateRevocations, (t) => {
      t.dropColumn("requestedByActorType");
      t.dropColumn("requestedByActorId");
      t.dropColumn("requestedByActorName");
      t.dropColumn("requestedVia");
    });
  });

  await alterWithLockTimeout(knex, async (tx) => {
    if (!(await tx.schema.hasColumn(TableName.CertificateRequests, "requestedVia"))) return;
    await tx.schema.alterTable(TableName.CertificateRequests, (t) => {
      t.dropColumn("requestedByActorType");
      t.dropColumn("requestedByActorId");
      t.dropColumn("requestedByActorName");
      t.dropColumn("requestedVia");
    });
  });

  await alterWithLockTimeout(knex, async (tx) => {
    if (!(await tx.schema.hasColumn(TableName.Certificate, "revokedVia"))) return;
    await tx.schema.alterTable(TableName.Certificate, (t) => {
      t.dropColumn("revokedByActorType");
      t.dropColumn("revokedByActorId");
      t.dropColumn("revokedByActorName");
      t.dropColumn("revokedVia");
      t.dropColumn("deletedByActorName");
      t.dropColumn("deletedVia");
    });
  });
}

const config = { transaction: false };
export { config };
