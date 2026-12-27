import { TableName, TKmipOrgConfigs } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { OrgKmipCa } from "../models/org-kmip-ca";
import { TOrgKmipCaStore } from "../services/dependencies";

export class OrgKmipCaStore implements TOrgKmipCaStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByOrg(orgId: string, options?: TReadOptions): Promise<OrgKmipCa | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.KmipOrgConfig).where({ orgId }).first()) as
        | TKmipOrgConfigs
        | undefined;
      return row ? OrgKmipCa.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOrgKmipCaByOrg" });
    }
  }

  // One per org (orgId is unique): callers create it under the org's CA init lock after re-reading.
  async insert(ca: OrgKmipCa): Promise<void> {
    try {
      await this.connection.writer()(TableName.KmipOrgConfig).insert(ca.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertOrgKmipCa" });
    }
  }
}
