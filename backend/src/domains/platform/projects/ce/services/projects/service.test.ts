import { randomUUID } from "node:crypto";

import { buildProjects } from "../../testing/build-projects";

describe("ProjectsService.listLiveProjectIds", () => {
  test("should keep live projects of any org, leaving out projects scheduled for deletion and unknown ids", async () => {
    // Setup
    const { projectsService, projectStore } = buildProjects();
    const live = projectStore.add({ orgId: randomUUID() });
    const otherOrgLive = projectStore.add({ orgId: randomUUID() });
    const deleting = projectStore.add({ orgId: live.orgId }, { deleteAfter: new Date(Date.now() + 60_000) });

    // Action
    const ids = await projectsService.listLiveProjectIds([live.id, otherOrgLive.id, deleting.id, randomUUID()]);

    // Assert
    expect(ids).toEqual(new Set([live.id, otherOrgLive.id]));
  });

  test("should return an empty set for no ids", async () => {
    // Setup
    const { projectsService, projectStore } = buildProjects();
    projectStore.add({ orgId: randomUUID() });

    // Action
    const ids = await projectsService.listLiveProjectIds([]);

    // Assert
    expect(ids.size).toBe(0);
  });
});
