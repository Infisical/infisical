import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { buildGatewayReachableSql } from "../../ce/data-access/gateway-reachability-sql";
import { TGatewayInstanceCounts, TGatewayInstanceCountStore } from "../services/dependencies";

export class GatewayInstanceCountStore implements TGatewayInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TGatewayInstanceCounts> {
    try {
      const row = await this.connection
        .reader(options)(TableName.GatewayV2)
        .whereRaw(buildGatewayReachableSql())
        .count()
        .first();
      return { activeGateways: toCount(row?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "GetGatewayInstanceCounts" });
    }
  }
}
