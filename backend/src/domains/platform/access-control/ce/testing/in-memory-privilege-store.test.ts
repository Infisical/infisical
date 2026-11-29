import { randomUUID } from "node:crypto";

import { ActorType } from "@app/lib/auth/actor-types";

import { InMemoryGrantStore } from "./in-memory-grant-store";
import { InMemoryPrivilegeStore } from "./in-memory-privilege-store";
import { privilegeStoreContract } from "./privilege-store-contract";

privilegeStoreContract("InMemoryPrivilegeStore", async () => {
  const grantStore = new InMemoryGrantStore();
  return {
    store: new InMemoryPrivilegeStore(grantStore),
    newProject: async () => ({ projectId: randomUUID(), userId: randomUUID(), identityId: randomUUID() }),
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
