import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TIncidentContact } from "../models/incident-contact";
import { TIncidentContactStore } from "../services/dependencies";

export class IncidentContactStore implements TIncidentContactStore {
  constructor(private readonly connection: TStoreConnection) {}

  async listByOrg(orgId: string, options?: TReadOptions): Promise<TIncidentContact[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.IncidentContact)
        .where({ orgId })) as TIncidentContact[];
      return rows;
    } catch (error) {
      throw new DatabaseError({ error, name: "Incident contact list" });
    }
  }

  async findByEmail(orgId: string, email: string, options?: TReadOptions): Promise<TIncidentContact | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.IncidentContact).where({ orgId, email }).first()) as
        | TIncidentContact
        | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Incident contact find one" });
    }
  }

  async insert(contact: { orgId: string; email: string }): Promise<TIncidentContact> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.IncidentContact)
        .insert(contact)
        .returning("*")) as TIncidentContact[];
      return row;
    } catch (error) {
      throw new DatabaseError({ error, name: "Incident contact create" });
    }
  }

  async deleteById(orgId: string, id: string): Promise<TIncidentContact | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.IncidentContact)
        .where({ orgId, id })
        .delete()
        .returning("*")) as TIncidentContact[];
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Incident contact delete" });
    }
  }
}
