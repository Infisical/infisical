import { TableName } from "@app/db/schemas";
import { TPrincipalActor } from "@app/domains/lib/actor-context";
import { TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TIdentityAttributeStore } from "../services/dependencies";
import { ATTRIBUTE_OWNER_COLUMNS } from "./actor-columns";

const ownerColumn = (actor: TPrincipalActor) => ATTRIBUTE_OWNER_COLUMNS[actor.type];

// Writes identity_metadata, the attributes a user or identity holds in one org.
export class IdentityAttributeStore implements TIdentityAttributeStore {
  constructor(private readonly connection: TStoreConnection) {}

  async replace({
    orgId,
    actor,
    attributes
  }: {
    orgId: string;
    actor: TPrincipalActor;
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

  async deleteForActor({ orgId, actor }: { orgId: string; actor: TPrincipalActor }): Promise<void> {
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
