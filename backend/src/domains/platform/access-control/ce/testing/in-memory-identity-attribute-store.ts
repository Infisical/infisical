import { randomUUID } from "node:crypto";

import { Actor, TPrincipalActorKind } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";

import { TActorAttribute, TActorAttributes, TIdentityAttributeStore } from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

export class InMemoryIdentityAttributeStore implements TIdentityAttributeStore {
  constructor(private readonly grantStore: InMemoryGrantStore) {}

  async replace({
    orgId,
    actor,
    attributes
  }: {
    orgId: string;
    actor: Actor;
    attributes: { key: string; value: string }[];
  }): Promise<TActorAttribute[]> {
    await this.deleteForActor({ orgId, actor });
    const now = new Date();
    return attributes.map(({ key, value }) => {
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
      return { id, key, value };
    });
  }

  async deleteForActor({ orgId, actor }: { orgId: string; actor: Actor }): Promise<void> {
    [...this.grantStore.rows.attributes.values()]
      .filter(
        (row) =>
          row.orgId === orgId && (actor.type === ActorType.USER ? row.userId === actor.id : row.identityId === actor.id)
      )
      .forEach((row) => this.grantStore.rows.attributes.delete(row.id));
  }

  async listForActors({
    actorType,
    actorIds,
    orgId
  }: {
    actorType: TPrincipalActorKind;
    actorIds: string[];
    orgId?: string;
  }): Promise<TActorAttributes[]> {
    const ids = new Set(actorIds);
    return [...this.grantStore.rows.attributes.values()].flatMap((row) => {
      const actorId = actorType === ActorType.USER ? row.userId : row.identityId;
      if (!actorId || !ids.has(actorId) || (orgId && row.orgId !== orgId)) return [];
      return [{ id: row.id, key: row.key, value: row.value, actorId }];
    });
  }
}
