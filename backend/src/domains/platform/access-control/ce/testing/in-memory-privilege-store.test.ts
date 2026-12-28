import { randomUUID } from "node:crypto";

import { ActorType } from "@app/lib/auth/actor-types";

import { InMemoryGrantSeeder } from "./in-memory-grant-seeder";
import { InMemoryGrantStore } from "./in-memory-grant-store";
import { InMemoryPrivilegeStore } from "./in-memory-privilege-store";
import { privilegeStoreContract } from "./privilege-store-contract";

privilegeStoreContract("InMemoryPrivilegeStore", async () => {
  const grantStore = new InMemoryGrantStore();
  const store = new InMemoryPrivilegeStore(grantStore);
  const projects = new Map<string, { id: string; orgId: string }>();
  store.useProjects(() => [...projects.values()]);
  return {
    store,
    seed: new InMemoryGrantSeeder(grantStore),
    newProject: async ({ orgId = randomUUID() } = {}) => {
      const projectId = randomUUID();
      projects.set(projectId, { id: projectId, orgId });
      return { orgId, projectId, userId: randomUUID(), identityId: randomUUID() };
    },
    newUser: async () => randomUUID(),
    newGrantId: async () => randomUUID(),
    addFolderGrant: async ({ projectId, actor, name }) => {
      const id = randomUUID();
      grantStore.rows.privileges.set(id, {
        id,
        name,
        isTemporary: false,
        permissions: [],
        projectId,
        actorUserId: actor.type === ActorType.USER ? actor.id : null,
        actorIdentityId: actor.type === ActorType.IDENTITY ? actor.id : null,
        folderId: randomUUID(),
        role: "viewer",
        createdAt: new Date(),
        updatedAt: new Date()
      });
      return id;
    }
  };
});
