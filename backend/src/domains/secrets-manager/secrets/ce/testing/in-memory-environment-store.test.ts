import { randomUUID } from "node:crypto";

import { describeEnvironmentStoreContract } from "./environment-store-contract";
import { InMemoryEnvironmentStore } from "./in-memory-environment-store";

describeEnvironmentStoreContract("in memory", async () => {
  const store = new InMemoryEnvironmentStore();
  return {
    store,
    newProject: async () => randomUUID(),
    addLive: async (env) => {
      const id = randomUUID();
      store.live.push({ projectId: env.projectId, id, slug: env.slug, name: env.name, position: env.position });
      return id;
    },
    addDeleted: async (env) => {
      const id = randomUUID();
      const existing = store.deleted.get(env.projectId) ?? [];
      store.deleted.set(env.projectId, [
        ...existing,
        {
          id,
          slug: env.slug,
          name: env.name,
          deleteAfter: env.deleteAfter,
          softDeletedAt: env.softDeletedAt,
          deletedBy: env.deletedBy
        }
      ]);
      return id;
    }
  };
});
