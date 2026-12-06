import { TableName } from "@app/db/schemas";
import { inList, TStoreConnection } from "@app/domains/lib/data-access";
import type { TGatewayConnectedKubernetesAuth } from "@app/domains/platform/gateway/ce/module";
import { DatabaseError } from "@app/lib/errors";

import { TKubernetesGatewayUsageStore } from "../services/dependencies";

type TGatewayColumn = "gatewayV2Id" | "gatewayPoolId";

// The configs that send through a gateway or pool. The retired v1 gatewayId column is not a usage: nothing can resolve
// it, so it does not hold a gateway back from deletion.
export class KubernetesGatewayUsageStore implements TKubernetesGatewayUsageStore {
  constructor(private readonly connection: TStoreConnection) {}

  findByGatewayId(gatewayId: string): Promise<TGatewayConnectedKubernetesAuth[]> {
    return this.$findBy("gatewayV2Id", gatewayId, "FindIdentityKubernetesAuthsByGatewayId");
  }

  countByGatewayIds(gatewayIds: string[]): Promise<Map<string, number>> {
    return this.$countBy("gatewayV2Id", gatewayIds, "CountIdentityKubernetesAuthsByGatewayIds");
  }

  findByGatewayPoolId(gatewayPoolId: string): Promise<TGatewayConnectedKubernetesAuth[]> {
    return this.$findBy("gatewayPoolId", gatewayPoolId, "FindIdentityKubernetesAuthsByGatewayPoolId");
  }

  countByGatewayPoolIds(gatewayPoolIds: string[]): Promise<Map<string, number>> {
    return this.$countBy("gatewayPoolId", gatewayPoolIds, "CountIdentityKubernetesAuthsByGatewayPoolIds");
  }

  private async $findBy(column: TGatewayColumn, id: string, name: string): Promise<TGatewayConnectedKubernetesAuth[]> {
    try {
      const db = this.connection.reader();
      return (await db(TableName.IdentityKubernetesAuth)
        .leftJoin(TableName.Identity, `${TableName.IdentityKubernetesAuth}.identityId`, `${TableName.Identity}.id`)
        .where(`${TableName.IdentityKubernetesAuth}.${column}`, id)
        .select(
          db.ref("id").withSchema(TableName.IdentityKubernetesAuth),
          db.ref("identityId").withSchema(TableName.IdentityKubernetesAuth),
          db.ref("name").withSchema(TableName.Identity).as("identityName")
        )) as TGatewayConnectedKubernetesAuth[];
    } catch (error) {
      throw new DatabaseError({ error, name });
    }
  }

  // One grouped query for every id, where legacy counted one gateway at a time.
  private async $countBy(column: TGatewayColumn, ids: string[], name: string): Promise<Map<string, number>> {
    const counts = new Map(ids.map((id) => [id, 0]));
    if (!ids.length) return counts;
    try {
      const db = this.connection.reader();
      const rows = (await db(TableName.IdentityKubernetesAuth)
        .where(inList(db, `${TableName.IdentityKubernetesAuth}.${column}`, ids, "uuid"))
        .groupBy(`${TableName.IdentityKubernetesAuth}.${column}`)
        .select(db.ref(column).withSchema(TableName.IdentityKubernetesAuth).as("id"))
        .count("* as count")) as { id: string; count: string | number }[];
      rows.forEach((row) => counts.set(row.id, Number(row.count)));
      return counts;
    } catch (error) {
      throw new DatabaseError({ error, name });
    }
  }
}
