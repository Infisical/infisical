import { randomUUID } from "node:crypto";

import { ActorType } from "@app/lib/auth/actor-types";

import { ActorRef } from "../models/actor-ref";
import { TIdentityAttributeWriteStore } from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

export class InMemoryIdentityAttributeWriteStore implements TIdentityAttributeWriteStore {
  constructor(private readonly grantStore: InMemoryGrantStore) {}

  async replace({
    orgId,
    actor,
    attributes
  }: {
    orgId: string;
    actor: ActorRef;
    attributes: { key: string; value: string }[];
  }): Promise<void> {
    await this.deleteForActor({ orgId, actor });
    const now = new Date();
    attributes.forEach(({ key, value }) => {
      const id = randomUUID();
      this.grantStore.rows.attributes.set(id, {
        id,
        orgId,
        key,
        value,
        userId: actor.type === ActorType.USER ? actor.id : null,
        identityId: actor.type === ActorType.IDENTITY ? actor.id : null,
        createdAt: now,
        updatedAt: now
      });
    });
  }

  async deleteForActor({ orgId, actor }: { orgId: string; actor: ActorRef }): Promise<void> {
    [...this.grantStore.rows.attributes.values()]
      .filter(
        (row) =>
          row.orgId === orgId && (actor.type === ActorType.USER ? row.userId === actor.id : row.identityId === actor.id)
      )
      .forEach((row) => this.grantStore.rows.attributes.delete(row.id));
  }
}
