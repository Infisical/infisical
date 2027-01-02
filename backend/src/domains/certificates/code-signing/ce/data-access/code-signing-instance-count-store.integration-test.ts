import { ProjectType, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { CodeSigningInstanceCountStore } from "./code-signing-instance-count-store";

// The counts are instance-wide, so this file gets its own database.
const h = setupIntegration({ freshDatabase: true });

describe("CodeSigningInstanceCountStore.getInstanceCounts", () => {
  const count = () => new CodeSigningInstanceCountStore(poolStoreConnection(h.db)).getInstanceCounts();

  test("should count the signers of every org", async () => {
    // Setup
    const before = await count();
    const [first, second] = await Promise.all([
      h.newTenant({ projectType: ProjectType.CertificateManager }),
      h.newTenant({ projectType: ProjectType.CertificateManager })
    ]);
    await h
      .db(TableName.PkiSigners)
      .insert([first, second].map(({ project }) => ({ projectId: project.id, name: "signer" })));

    // Action
    const after = await count();

    // Assert
    expect(after.pkiSigners - before.pkiSigners).toBe(2);
  });
});
