import { randomUUID } from "node:crypto";

import { describeAuditLogStreamStoreContract } from "../testing/audit-log-stream-store-contract";
import { buildAuditLogStreamStores } from "../testing/build-audit-log-storage";

describeAuditLogStreamStoreContract("AuditLogStreamStore contract: in memory", async () => {
  const { auditLogStreamStore } = buildAuditLogStreamStores();
  return { store: auditLogStreamStore, newOrgId: async () => randomUUID() };
});
