import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";

import { ActorRef } from "../models/actor-ref";
import { TIdentityAttributeWriteStore } from "../services/dependencies";

const ownerColumn = (actor: ActorRef) => (actor.type === ActorType.USER ? "userId" : "identityId");

// Writes identity_metadata, the attributes a user or identity holds in one org.
export class IdentityAttributeWriteStore implements TIdentityAttributeWriteStore {
  constructor(private readonly connection: TStoreConnection) {}

  async replace({
    orgId,
    actor,
    attributes
  }: {
    orgId: string;
    actor: ActorRef;
    attributes: { key: string; value: string }[];
  }): Promise<void> {
    try {
      const knex = this.connection.writer();
      await knex(TableName.IdentityMetadata)
        .where({ orgId, [ownerColumn(actor)]: actor.id })
        .delete();
      if (attributes.length) {
        await knex(TableName.IdentityMetadata).insert(
          attributes.map(({ key, value }) => ({ orgId, key, value, [ownerColumn(actor)]: actor.id }))
        );
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Replace actor attributes" });
    }
  }

  async deleteForActor({ orgId, actor }: { orgId: string; actor: ActorRef }): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.IdentityMetadata)
        .where({ orgId, [ownerColumn(actor)]: actor.id })
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete actor attributes" });
    }
  }
}
