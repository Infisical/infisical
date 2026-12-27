import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeAuditLogStreamStoreContract } from "../testing/audit-log-stream-store-contract";
import { AuditLogStreamStore } from "./audit-log-stream-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describe("AuditLogStreamStore", () => {
  const h = setupIntegration();

  describeAuditLogStreamStoreContract("AuditLogStreamStore contract: postgres", async () => ({
    store: new AuditLogStreamStore(poolStoreConnection(h.db, () => h.db)),
    newOrgId: async () => (await h.factories.organization()).id
  }));
});
