import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { IncidentContact, TIncidentContactRecord } from "../models/incident-contact";
import { TIncidentContactStore } from "../services/dependencies";

export class IncidentContactStore implements TIncidentContactStore {
  constructor(private readonly connection: TStoreConnection) {}

  async listByOrg(orgId: string, options?: TReadOptions): Promise<IncidentContact[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.IncidentContact)
        .where({ orgId })) as TIncidentContactRecord[];
      return rows.map((row) => IncidentContact.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "Incident contact list" });
    }
  }

  async findByEmail(orgId: string, email: string, options?: TReadOptions): Promise<IncidentContact | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.IncidentContact).where({ orgId, email }).first()) as
        | TIncidentContactRecord
        | undefined;
      return row ? IncidentContact.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Incident contact find one" });
    }
  }

  async countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number> {
    try {
      const reader = this.connection.reader(options);
      const row = (await reader(TableName.IncidentContact)
        .whereIn(
          "orgId",
          reader(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id")
        )
        .count({ count: "*" })
        .first()) as { count?: string | number } | undefined;
      return toCount(row?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Incident contact count" });
    }
  }

  async insert(contact: IncidentContact): Promise<IncidentContact> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.IncidentContact)
        .insert(contact.toJSON())
        .returning("*")) as TIncidentContactRecord[];
      return IncidentContact.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Incident contact create" });
    }
  }

  async deleteById(orgId: string, id: string): Promise<IncidentContact | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.IncidentContact)
        .where({ orgId, id })
        .delete()
        .returning("*")) as TIncidentContactRecord[];
      return row ? IncidentContact.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Incident contact delete" });
    }
  }
}
