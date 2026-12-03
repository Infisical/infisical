import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { INSTANCE_RELAY_CA_ID, InstanceRelayCa, OrgRelayCa } from "../models/relay-ca";
import { TRelayCaStore } from "../services/dependencies";

export class RelayCaStore implements TRelayCaStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findInstance(options?: TReadOptions): Promise<InstanceRelayCa | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.InstanceRelayConfig)
        .where({ id: INSTANCE_RELAY_CA_ID })
        .first();
      return row ? InstanceRelayCa.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindInstanceRelayCa" });
    }
  }

  async insertInstance(ca: InstanceRelayCa): Promise<void> {
    try {
      await this.connection.writer()(TableName.InstanceRelayConfig).insert(ca.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertInstanceRelayCa" });
    }
  }

  async findByOrg(orgId: string, options?: TReadOptions): Promise<OrgRelayCa | null> {
    if (!isUuidV4(orgId)) return null;
    try {
      const row = await this.connection.reader(options)(TableName.OrgRelayConfig).where({ orgId }).first();
      return row ? OrgRelayCa.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOrgRelayCa" });
    }
  }

  async insertOrg(ca: OrgRelayCa): Promise<void> {
    try {
      await this.connection.writer()(TableName.OrgRelayConfig).insert(ca.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertOrgRelayCa" });
    }
  }
}
