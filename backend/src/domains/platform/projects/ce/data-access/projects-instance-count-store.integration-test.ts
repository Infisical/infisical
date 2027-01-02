import { ProjectType } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { ProjectsInstanceCountStore } from "./projects-instance-count-store";

describe("ProjectsInstanceCountStore.getInstanceCounts", () => {
  const h = setupIntegration({ freshDatabase: true });

  test("should count projects by type and by org, including soft-deleted ones", async () => {
    // Setup
    const store = new ProjectsInstanceCountStore(poolStoreConnection(h.db, () => h.db));
    const before = await store.getInstanceCounts();
    const first = await h.factories.organization();
    const second = await h.factories.organization();
    await h.factories.project({ orgId: first.id, type: ProjectType.SecretManager });
    await h.factories.project({ orgId: first.id, type: ProjectType.KMS, deleteAfter: new Date() });
    await h.factories.project({ orgId: second.id, type: ProjectType.KMS });

    // Action
    const after = await store.getInstanceCounts();

    // Assert
    expect(after.projects - before.projects).toBe(3);
    expect(after.projectTypeBreakdown[ProjectType.KMS] - (before.projectTypeBreakdown[ProjectType.KMS] ?? 0)).toBe(2);
    expect(after.projectsByOrg.filter((row) => [first.id, second.id].includes(row.orgId))).toEqual(
      expect.arrayContaining([
        { orgId: first.id, projects: 2 },
        { orgId: second.id, projects: 1 }
      ])
    );
  });
});
