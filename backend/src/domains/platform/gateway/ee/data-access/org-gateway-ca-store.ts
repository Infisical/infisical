import { TableName, TOrgGatewayConfigV2 } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { OrgGatewayCa } from "../models/org-gateway-ca";
import { TOrgGatewayCaStore } from "../services/dependencies";

export class OrgGatewayCaStore implements TOrgGatewayCaStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByOrg(orgId: string, options?: TReadOptions): Promise<OrgGatewayCa | null> {
    if (!isUuidV4(orgId)) return null;
    try {
      const row = (await this.connection.reader(options)(TableName.OrgGatewayConfigV2).where({ orgId }).first()) as
        | TOrgGatewayConfigV2
        | undefined;
      return row ? OrgGatewayCa.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOrgGatewayCaByOrg" });
    }
  }

  // One per org (orgId is unique): callers create it under the org's CA init lock after re-reading.
  async insert(ca: OrgGatewayCa): Promise<void> {
    try {
      await this.connection.writer()(TableName.OrgGatewayConfigV2).insert(ca.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertOrgGatewayCa" });
    }
  }
}
