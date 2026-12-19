import { randomUUID } from "node:crypto";

import { describeAuditLogStreamStoreContract } from "../testing/audit-log-stream-store-contract";
import { buildAuditLogStreamsStores } from "../testing/build-audit-log-streams";

describeAuditLogStreamStoreContract("AuditLogStreamStore contract: in memory", async () => {
  const { auditLogStreamStore } = buildAuditLogStreamsStores();
  return { store: auditLogStreamStore, newOrgId: async () => randomUUID() };
});
