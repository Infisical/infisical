import type { ClickHouseClient as TClickHouseDriver } from "@clickhouse/client";
import RE2 from "re2";

import { IdentityAuthMethod, type TAuditLogs } from "@app/db/schemas";
import { DependencyTimeoutError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import type {
  TAuditLogEventCountQuery,
  TAuditLogView,
  TProjectAuditLogEventCountQuery
} from "../../../ce/services/dependencies";
import type {
  TAuditLogActorCount,
  TAuditLogDateActorCount,
  TAuditLogPage,
  TAuditLogRead,
  TAuditLogWriter,
  TClickHouseAuditLogReader
} from "../../services/dependencies";
import { compileMetadataScope } from "./metadata-scope-clause";

// count() is a UInt64, which ClickHouse quotes as a string in JSON output.
type TCountRow = { count: string };

// actorMetadata and eventMetadata are String columns, so they come back as raw JSON text.
type TAuditLogRow = {
  id: string;
  actor: string;
  actorMetadata: string;
  ipAddress: string;
  eventType: string;
  eventMetadata: string;
  userAgent: string;
  userAgentType: string;
  createdAt: string;
  orgId: string;
  projectId: string;
  expiresAt?: string;
};

// actorMetadata is stored as the JSON text the client sent, so its key order is not stable and grouping on the whole
// string would split one actor across rows. Only the keys insights reads are extracted and grouped on.
type TProjectActorCountRow = TCountRow & {
  date: string;
  actor: string;
  userId: string;
  email: string;
  username: string;
  identityId: string;
  name: string;
};

const SAFE_KEY_RE = new RE2(/^[a-zA-Z0-9_]+$/);

const AGGREGATE_SETTINGS = { max_execution_time: 10 };

const isTimeout = (error: unknown) => error instanceof Error && /timeout/i.test(error.message);

// ClickHouse's DateTime64 parser rejects the trailing 'Z'.
const toDateTime64 = (date: string) => date.replace("Z", "");

// JSONExtractString returns "" for a missing key. Dropping those gives callers the shape a Postgres actorMetadata has,
// so their `||` fallbacks behave the same for both stores.
const compactActorMetadata = (metadata: Record<string, string>) =>
  Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== ""));

// The audit log table in ClickHouse. Its ReplacingMergeTree drops rows repeating an id, so a retried batch is safe.
export class ClickHouseClient implements TAuditLogWriter, TClickHouseAuditLogReader {
  readonly backend = "clickhouse" as const;

  constructor(
    private readonly driver: TClickHouseDriver,
    private readonly tableName: string,
    private readonly insertSettings: Record<string, string | number | boolean>
  ) {}

  async insertBatch(rows: TAuditLogs[]): Promise<void> {
    await this.driver.insert({
      table: this.tableName,
      clickhouse_settings: this.insertSettings,
      values: rows,
      format: "JSONEachRow"
    });
  }

  async find(read: TAuditLogRead, page: TAuditLogPage): Promise<TAuditLogView[]> {
    const { whereClause, params } = ClickHouseClient.whereOf(read);
    try {
      const result = await this.driver.query({
        query: `
      SELECT
        id, actor, actorMetadata, ipAddress, eventType, eventMetadata,
        userAgent, userAgentType, orgId, projectId, expiresAt, createdAt
      FROM ${this.tableName}
      WHERE ${whereClause}
      ORDER BY createdAt DESC
      LIMIT {limit:UInt32}
      OFFSET {offset:UInt32}
    `,
        query_params: { ...params, limit: page.limit, offset: page.offset },
        format: "JSONEachRow"
      });
      const rows = await result.json<TAuditLogRow>();
      return rows.map((row) => ({
        id: row.id,
        actor: row.actor,
        actorMetadata: (row.actorMetadata ? JSON.parse(row.actorMetadata) : {}) as TAuditLogs["actorMetadata"],
        ipAddress: row.ipAddress || null,
        eventType: row.eventType,
        eventMetadata: (row.eventMetadata ? JSON.parse(row.eventMetadata) : null) as TAuditLogs["eventMetadata"],
        userAgent: row.userAgent || null,
        userAgentType: row.userAgentType || null,
        createdAt: new Date(row.createdAt),
        orgId: row.orgId || null,
        projectId: row.projectId || null,
        projectName: null,
        expiresAt: row.expiresAt ? new Date(row.expiresAt) : null
      }));
    } catch (error) {
      logger.error(error, "Failed to query audit logs from ClickHouse");
      throw new DatabaseError({ error });
    }
  }

  // No ORDER BY: the count only needs to know whether matches run past the limit, and sorting the window keeps
  // reading after it is already full.
  async countMatches(read: TAuditLogRead, limit: number): Promise<number> {
    const { whereClause, params } = ClickHouseClient.whereOf(read);
    try {
      const result = await this.driver.query({
        query: `
      SELECT count() AS count
      FROM (
        SELECT 1
        FROM ${this.tableName}
        WHERE ${whereClause}
        LIMIT {matchCap:UInt32}
      )
    `,
        query_params: { ...params, matchCap: limit },
        clickhouse_settings: AGGREGATE_SETTINGS,
        format: "JSONEachRow"
      });
      const rows = await result.json<{ count: string | number }>();
      const matched = Number(rows[0]?.count ?? 0);
      return Number.isFinite(matched) ? matched : 0;
    } catch (error) {
      if (isTimeout(error)) {
        throw new DependencyTimeoutError({
          message: "Failed to count audit logs due to timeout. Add more search filters.",
          cause: error
        });
      }
      logger.error(error, "Failed to count audit logs from ClickHouse");
      throw new DatabaseError({ error });
    }
  }

  // createdAt is stored without a timezone, so the bounds and toDate() are pinned to UTC. Otherwise they follow the
  // server's timezone and disagree with the UTC day buckets insights builds.
  async countOrgEventsByDate({
    orgId,
    eventTypes,
    startDate,
    endDate
  }: TAuditLogEventCountQuery): Promise<{ date: string; count: number }[]> {
    try {
      const rows = await this.aggregate<TCountRow & { date: string }>(
        `
      SELECT
        toDate(createdAt, 'UTC') AS date,
        count() AS count
      FROM ${this.tableName}
      WHERE orgId = {orgId:UUID}
        AND createdAt >= {startDate:DateTime64(6, 'UTC')}
        AND createdAt < {endDate:DateTime64(6, 'UTC')}
        AND eventType IN ({eventTypes:Array(String)})
      GROUP BY date
    `,
        { orgId, startDate: toDateTime64(startDate), endDate: toDateTime64(endDate), eventTypes }
      );
      return rows.map((row) => ({ ...row, count: Number(row.count) }));
    } catch (error) {
      logger.error(error, `Failed to aggregate audit logs by date from ClickHouse [orgId=${orgId}]`);
      throw new DatabaseError({ error });
    }
  }

  async countOrgIdentityEventsByAuthMethod({
    orgId,
    eventTypes,
    startDate,
    endDate
  }: TAuditLogEventCountQuery): Promise<{ authMethod: IdentityAuthMethod; count: number }[]> {
    try {
      const rows = await this.aggregate<TCountRow & { authMethod: IdentityAuthMethod }>(
        `
      SELECT
        JSONExtractString(actorMetadata, 'authMethod') AS authMethod,
        count() AS count
      FROM ${this.tableName}
      WHERE orgId = {orgId:UUID}
        AND createdAt >= {startDate:DateTime64(6, 'UTC')}
        AND createdAt < {endDate:DateTime64(6, 'UTC')}
        AND eventType IN ({eventTypes:Array(String)})
        AND actor = {actorType:String}
      GROUP BY authMethod
      HAVING authMethod IN ({authMethods:Array(String)})
    `,
        {
          orgId,
          startDate: toDateTime64(startDate),
          endDate: toDateTime64(endDate),
          eventTypes,
          actorType: ActorType.IDENTITY,
          authMethods: Object.values(IdentityAuthMethod)
        }
      );
      return rows.map((row) => ({ ...row, count: Number(row.count) }));
    } catch (error) {
      logger.error(error, `Failed to aggregate audit logs by identity auth method from ClickHouse [orgId=${orgId}]`);
      throw new DatabaseError({ error });
    }
  }

  // FINAL collapses rows a retried batch inserted twice (same id), which ReplacingMergeTree otherwise removes only at
  // some later merge. The primary key confines it to this project's time range.
  async countProjectEventsByDateAndActor({
    orgId,
    projectId,
    eventTypes,
    startDate,
    endDate
  }: TProjectAuditLogEventCountQuery): Promise<TAuditLogDateActorCount[]> {
    try {
      const rows = await this.aggregate<TProjectActorCountRow>(
        `
      SELECT
        toDate(createdAt, 'UTC') AS date,
        actor,
        JSONExtractString(actorMetadata, 'userId') AS userId,
        JSONExtractString(actorMetadata, 'email') AS email,
        JSONExtractString(actorMetadata, 'username') AS username,
        JSONExtractString(actorMetadata, 'identityId') AS identityId,
        JSONExtractString(actorMetadata, 'name') AS name,
        count() AS count
      FROM ${this.tableName} FINAL
      WHERE orgId = {orgId:UUID}
        AND projectId = {projectId:String}
        AND createdAt >= {startDate:DateTime64(6, 'UTC')}
        AND createdAt < {endDate:DateTime64(6, 'UTC')}
        AND eventType IN ({eventTypes:Array(String)})
      GROUP BY date, actor, userId, email, username, identityId, name
    `,
        { orgId, projectId, startDate: toDateTime64(startDate), endDate: toDateTime64(endDate), eventTypes }
      );
      return rows.map(({ date, actor, count, ...actorMetadata }) => ({
        date,
        actor,
        actorMetadata: compactActorMetadata(actorMetadata),
        count: Number(count)
      }));
    } catch (error) {
      logger.error(
        error,
        `Failed to aggregate audit logs by date and actor from ClickHouse [orgId=${orgId}] [projectId=${projectId}]`
      );
      throw new DatabaseError({ error });
    }
  }

  async countProjectEventsByAuthMethod({
    orgId,
    projectId,
    eventTypes,
    startDate,
    endDate
  }: TProjectAuditLogEventCountQuery): Promise<TAuditLogActorCount[]> {
    try {
      const rows = await this.aggregate<TCountRow & { actor: string; authMethod: string }>(
        `
      SELECT
        actor,
        JSONExtractString(actorMetadata, 'authMethod') AS authMethod,
        count() AS count
      FROM ${this.tableName} FINAL
      WHERE orgId = {orgId:UUID}
        AND projectId = {projectId:String}
        AND createdAt >= {startDate:DateTime64(6, 'UTC')}
        AND createdAt < {endDate:DateTime64(6, 'UTC')}
        AND eventType IN ({eventTypes:Array(String)})
      GROUP BY actor, authMethod
    `,
        { orgId, projectId, startDate: toDateTime64(startDate), endDate: toDateTime64(endDate), eventTypes }
      );
      return rows.map(({ actor, authMethod, count }) => ({
        actor,
        actorMetadata: compactActorMetadata({ authMethod }),
        count: Number(count)
      }));
    } catch (error) {
      logger.error(
        error,
        `Failed to aggregate audit logs by auth method from ClickHouse [orgId=${orgId}] [projectId=${projectId}]`
      );
      throw new DatabaseError({ error });
    }
  }

  private async aggregate<T>(query: string, params: Record<string, unknown>): Promise<T[]> {
    const result = await this.driver.query({
      query,
      query_params: params,
      clickhouse_settings: AGGREGATE_SETTINGS,
      format: "JSONEachRow"
    });
    return result.json<T>();
  }

  private static whereOf({ filter, scopes }: TAuditLogRead) {
    const conditions: string[] = [];
    const params: Record<string, unknown> = {};

    // orgId leads the primary key. The dates go in as DateTime64(6) so ClickHouse compares them with createdAt
    // without a string conversion.
    conditions.push("orgId = {orgId:UUID}");
    params.orgId = filter.orgId;
    conditions.push("createdAt >= {startDate:DateTime64(6)}");
    params.startDate = toDateTime64(filter.startDate);
    conditions.push("createdAt < {endDate:DateTime64(6)}");
    params.endDate = toDateTime64(filter.endDate);

    if (filter.projectId) {
      conditions.push("projectId = {projectId:String}");
      params.projectId = filter.projectId;
    }

    if (filter.userAgentType) {
      conditions.push("userAgentType = {userAgentType:String}");
      params.userAgentType = filter.userAgentType;
    }

    if (filter.actorType) {
      conditions.push("actor = {actorType:String}");
      params.actorType = filter.actorType;
    }

    const actorMatch = filter.actorMetadataMatch;
    if (actorMatch) {
      conditions.push("JSONExtractString(actorMetadata, {actorMetaKey:String}) = {actorId:String}");
      params.actorMetaKey = actorMatch.key;
      params.actorId = actorMatch.value;
    }

    if (filter.eventTypes) {
      conditions.push("eventType IN ({eventTypes:Array(String)})");
      params.eventTypes = filter.eventTypes;
    }

    if (filter.excludedEventTypes) {
      conditions.push("eventType NOT IN ({excludeEventTypes:Array(String)})");
      params.excludeEventTypes = filter.excludedEventTypes;
    }

    // An unsafe key can't go into the SQL. It is dropped from the filter rather than refused because the API accepts
    // any metadata key.
    let metaIdx = 0;
    Object.entries(filter.eventMetadata ?? {}).forEach(([key, value]) => {
      if (!SAFE_KEY_RE.test(key)) {
        logger.warn({ key }, "Skipping unsafe eventMetadata filter key in ClickHouse query");
        return;
      }
      conditions.push(`JSONExtractString(eventMetadata, {metaKey${metaIdx}:String}) = {metaVal${metaIdx}:String}`);
      params[`metaKey${metaIdx}`] = key;
      params[`metaVal${metaIdx}`] = value;
      metaIdx += 1;
    });

    scopes.forEach((scope, index) => {
      const { clause, params: scopeParams } = compileMetadataScope(scope, `scope${index}_`);
      conditions.push(clause);
      Object.assign(params, scopeParams);
    });

    const { secretFilters } = filter;
    if (secretFilters?.environment) {
      conditions.push("JSONExtractString(eventMetadata, 'environment') = {envFilter:String}");
      params.envFilter = secretFilters.environment;
    }
    if (secretFilters?.secretPath) {
      conditions.push("JSONExtractString(eventMetadata, 'secretPath') = {secretPathFilter:String}");
      params.secretPathFilter = secretFilters.secretPath;
    }
    // A single-secret event has secretKey at the top level; a multi-secret event lists its keys under `secrets`.
    if (secretFilters?.secretKey) {
      conditions.push(
        `(${[
          "JSONExtractString(eventMetadata, 'secretKey') = {secretKeyFilter:String}",
          "arrayExists(x -> JSONExtractString(x, 'secretKey') = {secretKeyFilter:String}, JSONExtractArrayRaw(eventMetadata, 'secrets'))"
        ].join(" OR ")})`
      );
      params.secretKeyFilter = secretFilters.secretKey;
    }

    return { whereClause: conditions.join(" AND "), params };
  }
}
