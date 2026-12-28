import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { OrgRelayCa } from "../models/org-relay-ca";
import { TOrgRelayCaStore } from "../services/dependencies";

export class OrgRelayCaStore implements TOrgRelayCaStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByOrg(orgId: string, options?: TReadOptions): Promise<OrgRelayCa | null> {
    if (!isUuidV4(orgId)) return null;
    try {
      const row = await this.connection.reader(options)(TableName.OrgRelayConfig).where({ orgId }).first();
      return row ? OrgRelayCa.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOrgRelayCa" });
    }
  }

  async insert(ca: OrgRelayCa): Promise<void> {
    try {
      await this.connection.writer()(TableName.OrgRelayConfig).insert(ca.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertOrgRelayCa" });
    }
  }
}
