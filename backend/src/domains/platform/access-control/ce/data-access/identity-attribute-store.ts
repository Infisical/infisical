import { TableName } from "@app/db/schemas";
import { TPrincipalActor, TPrincipalActorKind } from "@app/domains/lib/actor-context";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TActorAttribute, TActorAttributes, TIdentityAttributeStore } from "../services/dependencies";
import { ATTRIBUTE_OWNER_COLUMNS } from "./actor-columns";

const ownerColumn = (actor: TPrincipalActor) => ATTRIBUTE_OWNER_COLUMNS[actor.type];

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
  }): Promise<TActorAttribute[]> {
    try {
      const knex = this.connection.writer();
      await knex(TableName.IdentityMetadata)
        .where({ orgId, [ownerColumn(actor)]: actor.id })
        .delete();
      if (!attributes.length) return [];
      const inserted = (await knex
        .batchInsert(
          TableName.IdentityMetadata,
          attributes.map(({ key, value }) => ({ orgId, key, value, [ownerColumn(actor)]: actor.id }))
        )
        .returning(["id", "key", "value"])) as TActorAttribute[];
      return inserted.map(({ id, key, value }) => ({ id, key, value }));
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

  async listForActors(
    { actorType, actorIds, orgId }: { actorType: TPrincipalActorKind; actorIds: string[]; orgId?: string },
    options?: TReadOptions
  ): Promise<TActorAttributes[]> {
    if (!actorIds.length) return [];
    const column = ATTRIBUTE_OWNER_COLUMNS[actorType];
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.IdentityMetadata)
        .where(inList(knex, `${TableName.IdentityMetadata}.${column}`, actorIds, "uuid"))
        .select("id", "key", "value", knex.ref(column).as("actorId"));
      if (orgId) void query.where(`${TableName.IdentityMetadata}.orgId`, orgId);
      return (await query) as TActorAttributes[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List actor attributes" });
    }
  }
}
