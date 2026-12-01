import { ProjectType } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { Project } from "../models/project";
import { ProjectStore } from "./project-store";

const DAY = 24 * 60 * 60 * 1000;

describe("ProjectStore lifecycle on Postgres", () => {
  const h = setupIntegration();

  const store = () => new ProjectStore(poolStoreConnection(h.db, () => h.db));

  test("should soft delete a live project once, restore it in its grace period, then expire it", async () => {
    // Setup
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const { project: row } = await h.factories.project({ orgId: org.id, slug: "payments" });
    const project = Project.restore(row);
    project.softDelete({
      hardDelete: false,
      gracePeriod: true,
      deletedBy: { type: "user", id: user.id }
    });

    // Action
    const deleted = await store().softDelete(project);
    const deletedAgain = await store().softDelete(project);
    const restored = await store().restore(project.id, new Date());
    const liveProject = Project.restore(row);
    liveProject.expire(new Date());
    const expiredLive = await store().expire(liveProject);

    // Assert
    expect(deleted?.toJSON()).toMatchObject({ slug: "payments", deletedByActorId: user.id });
    expect(deletedAgain).toBeNull();
    expect(restored?.toJSON()).toMatchObject({ deleteAfter: null, softDeletedAt: null, deletedByActorId: null });
    expect(expiredLive).toBeNull();
  });

  test("should not restore a project whose grace period has ended", async () => {
    // Setup
    const org = await h.factories.organization();
    const { project } = await h.factories.project({
      orgId: org.id,
      softDeletedAt: new Date(Date.now() - 2 * DAY),
      deleteAfter: new Date(Date.now() - DAY)
    });

    // Action
    const restored = await store().restore(project.id, new Date());

    // Assert
    expect(restored).toBeNull();
    expect((await store().findIncludingDeleted(project.id))?.deleteAfter).not.toBeNull();
  });

  test("should list the org's projects in their grace period with who deleted them, soonest first", async () => {
    // Setup
    const org = await h.factories.organization();
    const user = await h.factories.user({ email: "ada@example.com", username: "ada@example.com", firstName: "Ada" });
    const deletedAt = new Date();
    const { project: later } = await h.factories.project({
      orgId: org.id,
      softDeletedAt: deletedAt,
      deleteAfter: new Date(Date.now() + 2 * DAY),
      deletedByActorType: "user",
      deletedByActorId: user.id
    });
    const { project: sooner } = await h.factories.project({
      orgId: org.id,
      type: ProjectType.KMS,
      softDeletedAt: deletedAt,
      deleteAfter: new Date(Date.now() + DAY)
    });
    await h.factories.project({ orgId: org.id, softDeletedAt: deletedAt, deleteAfter: new Date(Date.now() - 1000) });
    await h.factories.project({ orgId: org.id });

    // Action
    const all = await store().listDeleted(org.id);
    const secretsOnly = await store().listDeleted(org.id, ProjectType.SecretManager);

    // Assert
    expect(all.map((project) => project.id)).toEqual([sooner.id, later.id]);
    expect(all[0].deletedBy).toBeNull();
    expect(all[1].deletedBy).toEqual({
      type: "user",
      id: user.id,
      email: "ada@example.com",
      username: "ada@example.com",
      firstName: "Ada",
      lastName: user.lastName ?? null
    });
    expect(secretsOnly.map((project) => project.id)).toEqual([later.id]);
  });
});
