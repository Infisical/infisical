import { TableName, TScimEvents } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { ScimEvent } from "../models/scim-event";
import { TScimEventStore } from "../services/dependencies";

export class ScimEventStore implements TScimEventStore {
  constructor(private readonly connection: TStoreConnection) {}

  // scim_events is partitioned by createdAt, so the database's clock picks the partition, not this pod's.
  async insert(event: ScimEvent): Promise<ScimEvent> {
    const { id, orgId, eventType, event: payload } = event.toJSON();
    try {
      const [row] = await this.connection
        .writer()<TScimEvents>(TableName.ScimEvents)
        .insert({ id, orgId, eventType, event: payload })
        .returning("*");
      return ScimEvent.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "CreateScimEvent" });
    }
  }

  async listSince(
    { orgId, since, limit, offset }: { orgId: string; since: Date; limit: number; offset: number },
    options?: TReadOptions
  ): Promise<ScimEvent[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.ScimEvents)
        .where({ orgId })
        .andWhere("createdAt", ">=", since)
        .andWhere("createdAt", "<=", new Date())
        .orderBy("createdAt", "desc")
        .limit(limit)
        .offset(offset)) as TScimEvents[];
      return rows.map((row) => ScimEvent.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListScimEvents" });
    }
  }
}
