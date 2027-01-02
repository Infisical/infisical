import { poolStoreConnection, ReadFrom } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { AuditLogStream, LogProvider } from "../models/audit-log-stream";
import { AuditLogStorageInstanceCountStore } from "./audit-log-storage-instance-count-store";
import { AuditLogStreamStore } from "./audit-log-stream-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describe("AuditLogStorageInstanceCountStore", () => {
  const h = setupIntegration({ freshDatabase: true });

  test("should count every org's log streams", async () => {
    // Setup
    const connection = poolStoreConnection(h.db);
    const streams = new AuditLogStreamStore(connection);
    const insertStream = async () =>
      streams.insert(
        AuditLogStream.create({
          orgId: (await h.factories.organization()).id,
          provider: LogProvider.Datadog,
          encryptedCredentials: Buffer.from("credentials"),
          filters: null
        })
      );
    await insertStream();
    await insertStream();

    // Action
    const counts = await new AuditLogStorageInstanceCountStore(connection).getInstanceCounts({
      readFrom: ReadFrom.Primary
    });

    // Assert
    expect(counts).toEqual({ auditLogStreams: 2 });
  });
});
