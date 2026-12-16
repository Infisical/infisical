import { TableName, TGatewayPoolMemberships, TGatewayPools, TGatewaysV2 } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { buildGatewayReachableSql } from "../../ce/data-access/gateway-reachability-sql";
import { TGatewayRecord } from "../../ce/services/dependencies";
import { Gateway } from "../models/gateway";
import { GatewayPool } from "../models/gateway-pool";
import { TGatewayPoolStore } from "../services/dependencies";

type TPoolWithDetails = Awaited<ReturnType<TGatewayPoolStore["listByOrgWithDetails"]>>[number];
type TPoolMember = Awaited<ReturnType<TGatewayPoolStore["listMembers"]>>[number];

const pgCode = (error: unknown) => (error as { code?: string } | undefined)?.code;

const poolNameTaken = (name: string, cause: unknown) =>
  new RuleViolationError({ message: `A gateway pool named "${name}" already exists in this organization.`, cause });

export class GatewayPoolStore implements TGatewayPoolStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<GatewayPool | null> {
    if (!isUuidV4(id)) return null;
    try {
      const row = (await this.connection.reader(options)(TableName.GatewayPool).where({ id }).first()) as
        | TGatewayPools
        | undefined;
      return row ? GatewayPool.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindGatewayPoolById" });
    }
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }, options?: TReadOptions): Promise<GatewayPool | null> {
    if (!isUuidV4(id) || !isUuidV4(orgId)) return null;
    try {
      const row = (await this.connection.reader(options)(TableName.GatewayPool).where({ id, orgId }).first()) as
        | TGatewayPools
        | undefined;
      return row ? GatewayPool.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindGatewayPoolInOrg" });
    }
  }

  async listByOrgWithDetails(orgId: string, options?: TReadOptions): Promise<TPoolWithDetails[]> {
    if (!isUuidV4(orgId)) return [];
    try {
      const db = this.connection.reader(options);
      const rows = (await db(TableName.GatewayPool)
        .where(`${TableName.GatewayPool}.orgId`, orgId)
        .leftJoin(
          TableName.GatewayPoolMembership,
          `${TableName.GatewayPool}.id`,
          `${TableName.GatewayPoolMembership}.gatewayPoolId`
        )
        .leftJoin(TableName.GatewayV2, `${TableName.GatewayPoolMembership}.gatewayId`, `${TableName.GatewayV2}.id`)
        .select(selectAllTableCols(TableName.GatewayPool))
        .select(
          db.raw(`COUNT(DISTINCT ${TableName.GatewayPoolMembership}."gatewayId") AS "memberCount"`),
          db.raw(
            `COUNT(DISTINCT CASE WHEN ${buildGatewayReachableSql()} THEN ${TableName.GatewayPoolMembership}."gatewayId" END) AS "healthyMemberCount"`
          ),
          db.raw(
            `COALESCE(array_agg(DISTINCT ${TableName.GatewayPoolMembership}."gatewayId") FILTER (WHERE ${TableName.GatewayPoolMembership}."gatewayId" IS NOT NULL), '{}') AS "memberGatewayIds"`
          )
        )
        .groupBy(`${TableName.GatewayPool}.id`)
        .orderBy(`${TableName.GatewayPool}.name`, "asc")) as unknown as (TGatewayPools & {
        memberCount: string | number | null;
        healthyMemberCount: string | number | null;
        memberGatewayIds: string[] | null;
      })[];
      return rows.map(({ memberCount, healthyMemberCount, memberGatewayIds, ...pool }) => ({
        ...GatewayPool.restore(pool).toJSON(),
        memberCount: toCount(memberCount),
        healthyMemberCount: toCount(healthyMemberCount),
        memberGatewayIds: memberGatewayIds ?? []
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListGatewayPoolsByOrgWithDetails" });
    }
  }

  async listMembers(poolId: string, options?: TReadOptions): Promise<TPoolMember[]> {
    if (!isUuidV4(poolId)) return [];
    try {
      return (await this.connection
        .reader(options)(TableName.GatewayPoolMembership)
        .where(`${TableName.GatewayPoolMembership}.gatewayPoolId`, poolId)
        .join(TableName.GatewayV2, `${TableName.GatewayPoolMembership}.gatewayId`, `${TableName.GatewayV2}.id`)
        .select(
          `${TableName.GatewayV2}.id`,
          `${TableName.GatewayV2}.name`,
          `${TableName.GatewayV2}.relayId`,
          `${TableName.GatewayV2}.heartbeat`,
          `${TableName.GatewayV2}.heartbeatTTL`,
          `${TableName.GatewayV2}.directAddress`,
          `${TableName.GatewayV2}.directHeartbeat`
        )) as TPoolMember[];
    } catch (error) {
      throw new DatabaseError({ error, name: "ListGatewayPoolMembers" });
    }
  }

  async listHealthyMembers(poolId: string, options?: TReadOptions): Promise<TGatewayRecord[]> {
    if (!isUuidV4(poolId)) return [];
    try {
      const rows = (await this.connection
        .reader(options)(TableName.GatewayPoolMembership)
        .where(`${TableName.GatewayPoolMembership}.gatewayPoolId`, poolId)
        .join(TableName.GatewayV2, `${TableName.GatewayPoolMembership}.gatewayId`, `${TableName.GatewayV2}.id`)
        .whereRaw(buildGatewayReachableSql())
        .select(selectAllTableCols(TableName.GatewayV2))) as TGatewaysV2[];
      return rows.map((row) => Gateway.restore(row).toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "ListHealthyGatewayPoolMembers" });
    }
  }

  async listPoolIdsForGateway(gatewayId: string, options?: TReadOptions): Promise<string[]> {
    if (!isUuidV4(gatewayId)) return [];
    try {
      const rows = (await this.connection
        .reader(options)(TableName.GatewayPoolMembership)
        .where({ gatewayId })
        .select("gatewayPoolId")) as Pick<TGatewayPoolMemberships, "gatewayPoolId">[];
      return rows.map((row) => row.gatewayPoolId);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListGatewayPoolIdsForGateway" });
    }
  }

  async insert(pool: GatewayPool): Promise<void> {
    try {
      await this.connection.writer()(TableName.GatewayPool).insert(pool.toJSON());
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.UniqueViolation) throw poolNameTaken(pool.name, error);
      throw new DatabaseError({ error, name: "InsertGatewayPool" });
    }
  }

  async countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number> {
    if (!isUuidV4(rootOrgId)) return 0;
    try {
      const reader = this.connection.reader(options);
      const result = (await reader(TableName.GatewayPool)
        .whereIn(
          "orgId",
          reader(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id")
        )
        .count("id")
        .first()) as { count?: string | number } | undefined;
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountGatewayPoolsInOrgTree" });
    }
  }

  async rename(id: string, name: string): Promise<GatewayPool | null> {
    if (!isUuidV4(id)) return null;
    try {
      const [row] = (await this.connection
        .writer()(TableName.GatewayPool)
        .where({ id })
        .update({ name })
        .returning("*")) as TGatewayPools[];
      return row ? GatewayPool.restore(row) : null;
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.UniqueViolation) throw poolNameTaken(name, error);
      throw new DatabaseError({ error, name: "RenameGatewayPool" });
    }
  }

  async delete(pool: GatewayPool): Promise<void> {
    try {
      await this.connection.writer()(TableName.GatewayPool).where({ id: pool.id }).delete();
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.ForeignKeyViolation) {
        throw new RuleViolationError({
          message: `Cannot delete pool "${pool.name}" because it is referenced by one or more consumer configurations. Remove the pool reference from those configs first.`,
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "DeleteGatewayPool" });
    }
  }

  async addMember({ poolId, gatewayId }: { poolId: string; gatewayId: string }): Promise<TGatewayPoolMemberships> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.GatewayPoolMembership)
        .insert({ gatewayPoolId: poolId, gatewayId })
        .returning("*")) as TGatewayPoolMemberships[];
      return row;
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.UniqueViolation) {
        throw new RuleViolationError({ message: "This gateway is already a member of the pool.", cause: error });
      }
      throw new DatabaseError({ error, name: "AddGatewayPoolMember" });
    }
  }

  async removeMember({
    poolId,
    gatewayId
  }: {
    poolId: string;
    gatewayId: string;
  }): Promise<TGatewayPoolMemberships | null> {
    if (!isUuidV4(poolId) || !isUuidV4(gatewayId)) return null;
    try {
      const [row] = (await this.connection
        .writer()(TableName.GatewayPoolMembership)
        .where({ gatewayPoolId: poolId, gatewayId })
        .delete()
        .returning("*")) as TGatewayPoolMemberships[];
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "RemoveGatewayPoolMember" });
    }
  }
}
