import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeEnvironmentStoreContract } from "../testing/environment-store-contract";
import { EnvironmentStore } from "./environment-store";

describe("EnvironmentStore", () => {
  const h = setupIntegration();
  const store = () => new EnvironmentStore(poolStoreConnection(h.db, () => h.db));

  describeEnvironmentStoreContract("postgres", async () => {
    const org = await h.factories.organization();
    return {
      store: store(),
      newProject: async () => (await h.factories.project({ orgId: org.id, environments: [] })).project.id,
      addLive: async (env) => {
        const [row] = await h
          .db(TableName.Environment)
          .insert({
            projectId: env.projectId,
            slug: env.slug,
            name: env.name,
            position: env.position
          })
          .returning("id");
        return row.id;
      },
      addDeleted: async (env) => {
        const [row] = await h
          .db(TableName.Environment)
          .insert({
            projectId: env.projectId,
            slug: env.slug,
            name: env.name,
            position: env.position,
            deleteAfter: env.deleteAfter,
            softDeletedAt: env.softDeletedAt
          })
          .returning("id");
        return row.id;
      }
    };
  });

  test("should list each project's live environments in position order, skipping one being deleted", async () => {
    // Setup
    const tenant = await h.newTenant();
    const other = await h.newTenant();
    const [dev, staging] = tenant.environments;
    await h.db(TableName.Environment).where({ id: staging.id }).update({ deleteAfter: new Date() });

    // Action
    const live = await store().findLive([tenant.project.id]);

    // Assert
    expect(live.map((env) => env.id)).toEqual(
      tenant.environments.filter((env) => env.id !== staging.id).map((env) => env.id)
    );
    expect(live[0]).toEqual({ projectId: tenant.project.id, id: dev.id, slug: dev.slug, name: dev.name });
    expect(live.some((env) => env.projectId === other.project.id)).toBe(false);
  });

  test("should list environments waiting out their grace period with the user who deleted them", async () => {
    // Setup
    const tenant = await h.newTenant();
    const [dev, staging] = tenant.environments;
    const deleteAfter = new Date(Date.now() + 86_400_000);
    await h
      .db(TableName.Environment)
      .where({ id: staging.id })
      .update({ deleteAfter, softDeletedAt: new Date(), deletedByUserId: tenant.admin.id });
    await h.db(TableName.Environment).where({ id: dev.id }).update({ deleteAfter });

    // Action
    const deleted = await store().findDeleted(tenant.project.id);

    // Assert
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toMatchObject({
      id: staging.id,
      slug: staging.slug,
      deletedBy: { type: "user", id: tenant.admin.id, email: tenant.admin.email, username: tenant.admin.username }
    });
  });
});
