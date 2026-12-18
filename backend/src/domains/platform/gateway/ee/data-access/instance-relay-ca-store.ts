import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { InstanceRelayCa } from "../models/instance-relay-ca";
import { TInstanceRelayCaStore } from "../services/dependencies";

export class InstanceRelayCaStore implements TInstanceRelayCaStore {
  constructor(private readonly connection: TStoreConnection) {}

  async find(options?: TReadOptions): Promise<InstanceRelayCa | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.InstanceRelayConfig)
        .where({ id: InstanceRelayCa.ID })
        .first();
      return row ? InstanceRelayCa.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindInstanceRelayCa" });
    }
  }

  async insert(ca: InstanceRelayCa): Promise<void> {
    try {
      await this.connection.writer()(TableName.InstanceRelayConfig).insert(ca.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertInstanceRelayCa" });
    }
  }
}
