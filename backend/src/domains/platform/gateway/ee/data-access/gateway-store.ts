import { Knex } from "knex";

import { TableName, TGatewaysV2 } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection, toCount } from "@app/domains/lib/data-access";
import { DependencyTimeoutError, RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import {
  buildGatewayLastSeenSql,
  buildGatewayProbedSql,
  buildGatewayReachableSql
} from "../../ce/data-access/gateway-reachability-sql";
import { TGatewayWithOrgName } from "../../ce/services/dependencies";
import { Gateway } from "../models/gateway";
import { TGatewayProbeStatus, TGatewayReportedStatus } from "../models/gateway-health";
import {
  TGatewayListItem,
  TGatewayOfflineClaim,
  TGatewayRootOrgUsageCounts,
  TGatewayStore,
  TGatewayTransportWrite
} from "../services/dependencies";

const OFFLINE_CLAIM_STATEMENT_TIMEOUT_MS = 30_000;

const pgCode = (error: unknown) => (error as { code?: string } | undefined)?.code;

const nameTaken = (name: string, cause: unknown) =>
  new RuleViolationError({ message: `A gateway named "${name}" already exists`, cause });

// Same rule as Gateway.isOfflineAlertDue, evaluated on the database clock.
const buildOfflineAlertDueSql = () => {
  const alertedAt = `"${TableName.GatewayV2}"."healthAlertedAt"`;
  const lastSeen = buildGatewayLastSeenSql();
  return `(${buildGatewayProbedSql()} AND NOT ${buildGatewayReachableSql()} AND ${lastSeen} < NOW() - make_interval(secs => ${Gateway.OFFLINE_ALERT_MIN_SILENCE_SECONDS}) AND (${alertedAt} IS NULL OR (${alertedAt} < ${lastSeen} AND ${alertedAt} < NOW() - interval '1 hour')))`;
};

export class GatewayStore implements TGatewayStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<Gateway | null> {
    if (!isUuidV4(id)) return null;
    try {
      const row = (await this.connection.reader(options)(TableName.GatewayV2).where({ id }).first()) as
        | TGatewaysV2
        | undefined;
      return row ? Gateway.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindGatewayById" });
    }
  }

  // Inner join, as legacy findById: a gateway whose org row is gone is not found.
  async findWithOrgName(id: string, options?: TReadOptions): Promise<TGatewayWithOrgName | null> {
    if (!isUuidV4(id)) return null;
    try {
      const db = this.connection.reader(options);
      const row = (await db(TableName.GatewayV2)
        .join(TableName.Organization, `${TableName.GatewayV2}.orgId`, `${TableName.Organization}.id`)
        .where(`${TableName.GatewayV2}.id`, id)
        .select(selectAllTableCols(TableName.GatewayV2))
        .select(db.ref("name").withSchema(TableName.Organization).as("orgName"))
        .first()) as (TGatewaysV2 & { orgName: string }) | undefined;
      return row ? { ...Gateway.restore(row).toJSON(), orgName: row.orgName } : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindGatewayWithOrgName" });
    }
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }, options?: TReadOptions): Promise<Gateway | null> {
    if (!isUuidV4(id) || !isUuidV4(orgId)) return null;
    try {
      const row = (await this.connection.reader(options)(TableName.GatewayV2).where({ id, orgId }).first()) as
        | TGatewaysV2
        | undefined;
      return row ? Gateway.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindGatewayInOrg" });
    }
  }

  async findByName({ orgId, name }: { orgId: string; name: string }, options?: TReadOptions): Promise<Gateway | null> {
    if (!isUuidV4(orgId)) return null;
    try {
      const row = (await this.connection.reader(options)(TableName.GatewayV2).where({ orgId, name }).first()) as
        | TGatewaysV2
        | undefined;
      return row ? Gateway.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindGatewayByName" });
    }
  }

  async findByIdentity(
    { identityId, orgId }: { identityId: string; orgId?: string },
    options?: TReadOptions
  ): Promise<Gateway | null> {
    if (!isUuidV4(identityId) || (orgId !== undefined && !isUuidV4(orgId))) return null;
    try {
      const query = this.connection.reader(options)(TableName.GatewayV2).where({ identityId });
      if (orgId !== undefined) void query.where({ orgId });
      const row = (await query.first()) as TGatewaysV2 | undefined;
      return row ? Gateway.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindGatewayByIdentity" });
    }
  }

  async listByOrg(orgId: string, options?: TReadOptions): Promise<TGatewayListItem[]> {
    if (!isUuidV4(orgId)) return [];
    try {
      const db = this.connection.reader(options);
      const rows = (await db(TableName.GatewayV2)
        .where(`${TableName.GatewayV2}.orgId`, orgId)
        .leftJoin(TableName.Identity, `${TableName.Identity}.id`, `${TableName.GatewayV2}.identityId`)
        .select(selectAllTableCols(TableName.GatewayV2))
        .select(db.ref("name").withSchema(TableName.Identity).as("identityName"))) as (TGatewaysV2 & {
        identityName: string | null;
      })[];
      return rows.map(({ identityName, ...row }) => ({
        ...Gateway.restore(row).toJSON(),
        identity: row.identityId ? { id: row.identityId, name: identityName as string } : null
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListGatewaysByOrg" });
    }
  }

  async listByIds({ orgId, ids }: { orgId: string; ids: string[] }, options?: TReadOptions): Promise<Gateway[]> {
    const validIds = ids.filter(isUuidV4);
    if (!validIds.length || !isUuidV4(orgId)) return [];
    try {
      const db = this.connection.reader(options);
      const rows = (await db(TableName.GatewayV2)
        .where({ orgId })
        .where(inList(db, "id", validIds, "uuid"))) as TGatewaysV2[];
      return rows.map((row) => Gateway.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListGatewaysByIds" });
    }
  }

  async listByRelay(relayId: string, options?: TReadOptions): Promise<Gateway[]> {
    if (!isUuidV4(relayId)) return [];
    try {
      const rows = (await this.connection.reader(options)(TableName.GatewayV2).where({ relayId })) as TGatewaysV2[];
      return rows.map((row) => Gateway.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListGatewaysByRelay" });
    }
  }

  async countByOrg(orgId: string, options?: TReadOptions): Promise<number> {
    if (!isUuidV4(orgId)) return 0;
    try {
      const result = (await this.connection
        .reader(options)(TableName.GatewayV2)
        .where({ orgId })
        .count("id")
        .first()) as { count?: string | number } | undefined;
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountGatewaysByOrg" });
    }
  }

  async insert(gateway: Gateway): Promise<void> {
    try {
      await this.connection.writer()(TableName.GatewayV2).insert(gateway.toJSON());
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.UniqueViolation) throw nameTaken(gateway.name, error);
      throw new DatabaseError({ error, name: "InsertGateway" });
    }
  }

  // Merges only what the legacy registration wrote, so a re-registration keeps the row's id, token version and PAM
  // session key.
  async upsertForIdentity(gateway: Gateway): Promise<Gateway> {
    try {
      const [row] = (await this.connection
        .writer()<TGatewaysV2>(TableName.GatewayV2)
        .insert({
          id: gateway.id,
          orgId: gateway.orgId,
          name: gateway.name,
          identityId: gateway.identityId,
          cliVersion: gateway.cliVersion,
          cliVersionReportedAt: gateway.cliVersionReportedAt,
          relayId: gateway.relayId,
          directAddress: gateway.directAddress,
          directHeartbeat: null,
          heartbeat: null
        })
        .onConflict("identityId")
        .merge([
          "orgId",
          "name",
          "identityId",
          "cliVersion",
          "cliVersionReportedAt",
          "relayId",
          "directAddress",
          "directHeartbeat",
          "heartbeat"
        ])
        .returning("*")) as TGatewaysV2[];
      return Gateway.restore(row);
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.UniqueViolation) {
        throw new RuleViolationError({ message: "A gateway with this name already exists", cause: error });
      }
      throw new DatabaseError({ error, name: "UpsertGatewayForIdentity" });
    }
  }

  async rename(id: string, name: string): Promise<Gateway | null> {
    if (!isUuidV4(id)) return null;
    try {
      const [row] = (await this.connection
        .writer()(TableName.GatewayV2)
        .where({ id })
        .update({ name })
        .returning("*")) as TGatewaysV2[];
      return row ? Gateway.restore(row) : null;
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.UniqueViolation) throw nameTaken(name, error);
      throw new DatabaseError({ error, name: "RenameGateway" });
    }
  }

  async writeTransports({
    id,
    tokenVersion,
    transports
  }: {
    id: string;
    tokenVersion: number;
    transports: TGatewayTransportWrite;
  }): Promise<boolean> {
    if (!isUuidV4(id)) return false;
    const { relayId, directAddress, heartbeat, directHeartbeat, cliVersion, cliVersionReportedAt } = transports;
    const columns: Partial<TGatewaysV2> = { relayId, directAddress, heartbeat, directHeartbeat };
    if (cliVersion !== undefined) columns.cliVersion = cliVersion;
    if (cliVersionReportedAt !== undefined) columns.cliVersionReportedAt = cliVersionReportedAt;
    if (transports.healthAlertedAt === null) columns.healthAlertedAt = null;
    try {
      const rows = await this.connection
        .writer()(TableName.GatewayV2)
        .where({ id, tokenVersion })
        .update(columns)
        .returning("id");
      return rows.length > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "WriteGatewayTransports" });
    }
  }

  async saveAgentReport(
    id: string,
    report: {
      capabilities: unknown;
      cliVersion: string | null;
      cliVersionReportedAt: Date | null;
      reportedStatus?: TGatewayReportedStatus;
    }
  ): Promise<void> {
    if (!isUuidV4(id)) return;
    const columns: Partial<TGatewaysV2> = {
      capabilities: report.capabilities,
      cliVersion: report.cliVersion,
      cliVersionReportedAt: report.cliVersionReportedAt
    };
    if (report.reportedStatus) {
      columns.reportedStatus = JSON.stringify(report.reportedStatus);
      columns.reportedStatusAt = new Date();
    }
    try {
      await this.connection.writer()(TableName.GatewayV2).where({ id }).update(columns);
    } catch (error) {
      throw new DatabaseError({ error, name: "SaveGatewayAgentReport" });
    }
  }

  async saveProbeStatus(id: string, probeStatus: TGatewayProbeStatus, at: Date): Promise<void> {
    if (!isUuidV4(id)) return;
    try {
      await this.connection
        .writer()(TableName.GatewayV2)
        .where({ id })
        .update({ probeStatus: JSON.stringify(probeStatus), probeStatusAt: at });
    } catch (error) {
      throw new DatabaseError({ error, name: "SaveGatewayProbeStatus" });
    }
  }

  async recordProbe(
    id: string,
    { transport, at, heartbeatTTL }: { transport: "direct" | "relay" | "none"; at: Date; heartbeatTTL: number }
  ): Promise<void> {
    if (!isUuidV4(id)) return;
    const columns: Partial<TGatewaysV2> = { heartbeatTTL };
    if (transport === "direct") columns.directHeartbeat = at;
    if (transport === "relay") columns.heartbeat = at;
    try {
      await this.connection.writer()(TableName.GatewayV2).where({ id }).update(columns);
    } catch (error) {
      throw new DatabaseError({ error, name: "RecordGatewayProbe" });
    }
  }

  async bumpTokenVersion(id: string): Promise<number | null> {
    if (!isUuidV4(id)) return null;
    try {
      const db = this.connection.writer();
      const [row] = (await db(TableName.GatewayV2)
        .where({ id })
        .update({
          tokenVersion: db.raw('"tokenVersion" + 1') as unknown as number,
          heartbeat: null,
          directHeartbeat: null,
          heartbeatTTL: null,
          reportedStatus: null,
          reportedStatusAt: null,
          probeStatus: null,
          probeStatusAt: null
        })
        .returning("tokenVersion")) as { tokenVersion: number }[];
      return row ? row.tokenVersion : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "BumpGatewayTokenVersion" });
    }
  }

  async clearTransports(id: string): Promise<void> {
    if (!isUuidV4(id)) return;
    try {
      await this.connection.writer()(TableName.GatewayV2).where({ id }).update({
        relayId: null,
        directAddress: null,
        reportedStatus: null,
        reportedStatusAt: null,
        probeStatus: null,
        probeStatusAt: null
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "ClearGatewayTransports" });
    }
  }

  async saveEncryptedPamSessionKey(id: string, encryptedPamSessionKey: Buffer): Promise<void> {
    if (!isUuidV4(id)) return;
    try {
      await this.connection.writer()(TableName.GatewayV2).where({ id }).update({ encryptedPamSessionKey });
    } catch (error) {
      throw new DatabaseError({ error, name: "SaveGatewayPamSessionKey" });
    }
  }

  async delete(id: string): Promise<Gateway | null> {
    if (!isUuidV4(id)) return null;
    try {
      const [row] = (await this.connection
        .writer()(TableName.GatewayV2)
        .where({ id })
        .delete()
        .returning("*")) as TGatewaysV2[];
      return row ? Gateway.restore(row) : null;
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.ForeignKeyViolation) {
        throw new RuleViolationError({
          message: "Failed to delete gateway because it is attached to active resources",
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "DeleteGateway" });
    }
  }

  async listOfflineDue(options?: TReadOptions): Promise<{ id: string; orgId: string; name: string }[]> {
    try {
      return (await this.connection
        .reader(options)(TableName.GatewayV2)
        .whereRaw(buildOfflineAlertDueSql())
        .select("id", "orgId", "name")) as { id: string; orgId: string; name: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "ListGatewaysOfflineDue" });
    }
  }

  // Joins organizations for rootOrgId (null on a root org), as findWithOrgName joins it for the name.
  async listUsageByRootOrg(options?: TReadOptions): Promise<TGatewayRootOrgUsageCounts[]> {
    const db = this.connection.reader(options);
    const gateway = (column: string) => `"${TableName.GatewayV2}"."${column}"`;
    const orgColumns = [`${TableName.Organization}.rootOrgId`, `${TableName.Organization}.id`];
    const countWhere = (condition: string, alias: string) =>
      db.raw(`(count(*) filter (where ${condition}))::int as "${alias}"`);

    try {
      return (await db(TableName.GatewayV2)
        .join(TableName.Organization, `${TableName.GatewayV2}.orgId`, `${TableName.Organization}.id`)
        .groupBy(db.raw(`COALESCE(??, ??)`, orgColumns))
        .select(db.raw(`COALESCE(??, ??) as "rootOrgId"`, orgColumns))
        .select(db.raw(`count(*)::int as "gateways"`))
        .select(countWhere(buildGatewayReachableSql(), "reachableGateways"))
        .select(
          countWhere(`${gateway("directAddress")} is not null and ${gateway("relayId")} is null`, "directOnlyGateways")
        )
        .select(
          countWhere(`${gateway("directAddress")} is null and ${gateway("relayId")} is not null`, "relayOnlyGateways")
        )
        .select(
          countWhere(
            `${gateway("directAddress")} is not null and ${gateway("relayId")} is not null`,
            "directAndRelayGateways"
          )
        )
        .select(
          countWhere(
            `${gateway("cliVersion")} is null and ${gateway("cliVersionReportedAt")} is not null`,
            "gatewaysWithUnreportedCliVersion"
          )
        )
        .select(
          countWhere(
            `${gateway("cliVersion")} is null and ${gateway("cliVersionReportedAt")} is null`,
            "gatewaysWithUnknownCliVersion"
          )
        )
        .select(
          db.raw(
            `coalesce(array_agg(distinct ${gateway("cliVersion")}) filter (where ${gateway("cliVersion")} is not null), '{}') as "cliVersions"`
          )
        )) as TGatewayRootOrgUsageCounts[];
    } catch (error) {
      throw new DatabaseError({ error, name: "ListGatewayUsageByRootOrg" });
    }
  }

  // Re-checks due-ness on the primary, so a lagging replica or an overlapping run can't alert twice and a gateway that
  // recovered since it was listed is skipped. SET LOCAL only lasts as long as a transaction (outside one it would
  // leak onto a pooled connection), and the timeout is meant to bound the caller's event insert after this too, so
  // the claim refuses to run outside a transaction.
  async claimOfflineAlerts(ids: string[]): Promise<TGatewayOfflineClaim[]> {
    const db = this.connection.writer();
    if (!(db as Knex.Transaction).isTransaction) {
      throw new Error("Claiming gateway offline alerts must run inside a transaction");
    }
    const validIds = ids.filter(isUuidV4);
    if (validIds.length === 0) return [];
    try {
      await db.raw(`SET LOCAL statement_timeout = ${OFFLINE_CLAIM_STATEMENT_TIMEOUT_MS}`);
      const rows = (await db(TableName.GatewayV2)
        .whereIn("id", validIds)
        .whereRaw(buildOfflineAlertDueSql())
        .update({ healthAlertedAt: new Date() })
        .returning(["id", "orgId", "name", "heartbeat", "directHeartbeat"])) as Pick<
        TGatewaysV2,
        "id" | "orgId" | "name" | "heartbeat" | "directHeartbeat"
      >[];
      // A due gateway was probed, so at least one of the two is set.
      return rows.map(({ id, orgId, name, heartbeat, directHeartbeat }) => ({
        id,
        orgId,
        name,
        lastSeenAt: new Date(Math.max(heartbeat?.getTime() ?? 0, directHeartbeat?.getTime() ?? 0))
      }));
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.QueryCanceled) {
        throw new DependencyTimeoutError({
          message: "Claiming gateway offline alerts timed out. The next health check run will retry.",
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "ClaimGatewayOfflineAlerts" });
    }
  }
}
