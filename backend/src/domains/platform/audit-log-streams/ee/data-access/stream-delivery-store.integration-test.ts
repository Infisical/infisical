import { TableName, TAuditLogStreamOutbox } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { AuditLogStream, LogProvider } from "../models/audit-log-stream";
import {
  describeStreamDeliveryStoreContract,
  TStoredStreamDeliveryRow
} from "../testing/stream-delivery-store-contract";
import { AuditLogStreamStore } from "./audit-log-stream-store";
import { StreamDeliveryStore } from "./stream-delivery-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

// The stale sweep, the overdue scan and both prunes touch every stream's rows, so this file gets its own database.
const h = setupIntegration({ freshDatabase: true });

describeStreamDeliveryStoreContract("StreamDeliveryStore", async () => {
  await h.db(TableName.AuditLogStreamOutbox).delete();
  const auditLogStreamStore = new AuditLogStreamStore(poolStoreConnection(h.db, () => h.db));
  return {
    store: new StreamDeliveryStore(poolStoreConnection(h.db, () => h.db)),
    transaction: (work) => h.db.transaction((trx) => work(new StreamDeliveryStore(singleStoreConnection(trx)))),
    newStream: async () => {
      const stream = await auditLogStreamStore.insert(
        AuditLogStream.create({
          orgId: (await h.factories.organization()).id,
          provider: LogProvider.Custom,
          encryptedCredentials: Buffer.from("c"),
          filters: null
        })
      );
      return { id: stream.id, orgId: stream.orgId, provider: stream.provider };
    },
    deleteStream: async (streamId) => {
      await auditLogStreamStore.deleteById(streamId);
    },
    rows: async (streamId) =>
      (
        await h
          .db(TableName.AuditLogStreamOutbox)
          .where({ streamId })
          .orderBy("id", "asc")
          .select<TAuditLogStreamOutbox[]>("*")
      ).map((row) => ({ ...row, id: String(row.id), lockedAt: row.lockedAt ?? null }) as TStoredStreamDeliveryRow),
    // A trigger stamps updatedAt on every update, so backdating needs it off.
    patch: (id, values) =>
      h.db.transaction(async (trx) => {
        await trx.raw("ALTER TABLE ?? DISABLE TRIGGER USER", [TableName.AuditLogStreamOutbox]);
        await trx(TableName.AuditLogStreamOutbox).where({ id }).update(values);
        await trx.raw("ALTER TABLE ?? ENABLE TRIGGER USER", [TableName.AuditLogStreamOutbox]);
      })
  };
});
