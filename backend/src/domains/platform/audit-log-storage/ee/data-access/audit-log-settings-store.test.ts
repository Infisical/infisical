import { randomUUID } from "node:crypto";

import { describeAuditLogSettingsStoreContract } from "../testing/audit-log-settings-store-contract";
import { InMemoryAuditLogSettingsStore } from "../testing/in-memory-audit-log-settings-store";

describeAuditLogSettingsStoreContract("InMemoryAuditLogSettingsStore", async () => ({
  store: new InMemoryAuditLogSettingsStore(),
  orgId: randomUUID(),
  projectId: randomUUID()
}));
