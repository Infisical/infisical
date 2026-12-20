import { randomUUID } from "node:crypto";

import { AuditLogStream, LogProvider } from "../models/audit-log-stream";
import { buildAuditLogStreamsStores } from "../testing/build-audit-log-streams";
import { describeStreamDeliveryStoreContract } from "../testing/stream-delivery-store-contract";

describeStreamDeliveryStoreContract("StreamDeliveryStore contract: in memory", async () => {
  const { auditLogStreamStore, streamDeliveryStore, transactionRunner } = buildAuditLogStreamsStores();
  return {
    store: streamDeliveryStore,
    transaction: (work) => transactionRunner.run(({ stores }) => work(stores.streamDeliveryStore)),
    newStream: async () => {
      const stream = await auditLogStreamStore.insert(
        AuditLogStream.create({
          orgId: randomUUID(),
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
    rows: async (streamId) => streamDeliveryStore.all(streamId),
    patch: async (id, values) => streamDeliveryStore.patch(id, values)
  };
});
