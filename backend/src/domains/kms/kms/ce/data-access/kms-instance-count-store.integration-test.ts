import { ProjectType, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { KmsInstanceCountStore } from "./kms-instance-count-store";

// The counts are instance-wide, so this file gets its own database.
const h = setupIntegration({ freshDatabase: true });

describe("KmsInstanceCountStore.getInstanceCounts", () => {
  const count = () => new KmsInstanceCountStore(poolStoreConnection(h.db)).getInstanceCounts();

  test("should count the KMIP clients of every org", async () => {
    // Setup
    const before = await count();
    const [first, second] = await Promise.all([
      h.newTenant({ projectType: ProjectType.KMS }),
      h.newTenant({ projectType: ProjectType.KMS })
    ]);
    await h
      .db(TableName.KmipClient)
      .insert([first, second].map(({ project }) => ({ projectId: project.id, name: "client" })));

    // Action
    const after = await count();

    // Assert
    expect(after.kmipClients - before.kmipClients).toBe(2);
  });
});
