import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray, sanitizeSqlLikeString } from "@app/lib/fn";
import { selectAllTableCols } from "@app/lib/knex";
import { OrderByDirection } from "@app/lib/types";

import { Resource, TResourceRecord } from "../models/resource";
import {
  SecretScanningFindingStatus,
  SecretScanningResourceOrderBy,
  SecretScanningScanStatus
} from "../models/secret-scanning-enums";
import { TResourceDetails, TResourceFilter, TResourceStore } from "../services/dependencies";
import { requireTransaction } from "./require-transaction";

// Keeps an insert under the 65,535 values Postgres takes in one statement.
const UPSERT_CHUNK_SIZE = 5000;

export class ResourceStore implements TResourceStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<Resource | null> {
    try {
      const row = await this.connection.reader(options)(TableName.SecretScanningResource).where({ id }).first();
      return row ? Resource.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretScanningResourceById" });
    }
  }

  async findInDataSource(
    input: { dataSourceId: string } & ({ id: string } | { externalId: string }),
    options?: TReadOptions
  ): Promise<Resource | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.SecretScanningResource)
        .where({ dataSourceId: input.dataSourceId })
        .where("id" in input ? { id: input.id } : { externalId: input.externalId })
        .first();
      return row ? Resource.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretScanningResourceInDataSource" });
    }
  }

  async listByDataSourceId(dataSourceId: string, options?: TReadOptions): Promise<Resource[]> {
    try {
      const rows = await this.connection.reader(options)(TableName.SecretScanningResource).where({ dataSourceId });
      return rows.map((row) => Resource.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSecretScanningResourcesByDataSourceId" });
    }
  }

  async searchWithDetails(
    {
      dataSourceId,
      filter: { search, orderBy, orderDirection, offset, limit }
    }: { dataSourceId: string; filter: TResourceFilter },
    options?: TReadOptions
  ): Promise<{ resources: (TResourceRecord & TResourceDetails)[]; totalCount: number }> {
    try {
      const db = this.connection.reader(options);
      const direction = orderDirection === OrderByDirection.ASC ? "asc" : "desc";

      const baseQuery = db(TableName.SecretScanningResource).where(
        `${TableName.SecretScanningResource}.dataSourceId`,
        dataSourceId
      );
      if (search) {
        void baseQuery.whereILike(`${TableName.SecretScanningResource}.name`, `%${sanitizeSqlLikeString(search)}%`);
      }

      const resourcesQuery = baseQuery
        .clone()
        .joinRaw(
          `LEFT JOIN LATERAL (SELECT "status", "statusMessage", "createdAt" FROM ?? WHERE "resourceId" = ??.id ORDER BY "createdAt" DESC LIMIT 1) AS "lastScan" ON TRUE`,
          [TableName.SecretScanningScan, TableName.SecretScanningResource]
        )
        // A queued scan has no start time yet, so the last scan time comes from the latest scan that actually started.
        .joinRaw(
          `LEFT JOIN LATERAL (SELECT "startedAt" FROM ?? WHERE "resourceId" = ??.id AND "startedAt" IS NOT NULL ORDER BY "startedAt" DESC LIMIT 1) AS "lastStartedScan" ON TRUE`,
          [TableName.SecretScanningScan, TableName.SecretScanningResource]
        )
        .joinRaw(
          `LEFT JOIN LATERAL (
             SELECT COUNT(*)::int AS "count" FROM ?? AS f
             WHERE f."status" = ? AND f.id IN (
               SELECT l."findingId" FROM ?? AS l WHERE l."resourceId" = ??.id
               UNION ALL
               SELECT u.id FROM ?? AS u
               WHERE u."resourceId" = ??.id AND NOT EXISTS (SELECT 1 FROM ?? AS ul WHERE ul."findingId" = u.id)
             )
           ) AS "unresolved" ON TRUE`,
          [
            TableName.SecretScanningFinding,
            SecretScanningFindingStatus.Unresolved,
            TableName.SecretScanningFindingLocation,
            TableName.SecretScanningResource,
            TableName.SecretScanningFinding,
            TableName.SecretScanningResource,
            TableName.SecretScanningFindingLocation
          ]
        )
        .select(selectAllTableCols(TableName.SecretScanningResource))
        .select(
          db.ref("status").withSchema("lastScan").as("lastScanStatus"),
          db.ref("statusMessage").withSchema("lastScan").as("lastScanStatusMessage"),
          db.ref("startedAt").withSchema("lastStartedScan").as("lastScannedAt"),
          db.ref("count").withSchema("unresolved").as("unresolvedFindings")
        );

      switch (orderBy) {
        case SecretScanningResourceOrderBy.Status:
          // Mirrors the precedence of the status the UI shows: an unfinished last scan wins over findings.
          void resourcesQuery
            .orderByRaw(
              `CASE
                WHEN "lastScan"."status" = ? THEN 0
                WHEN "lastScan"."status" = ? THEN 2
                WHEN "lastScan"."status" = ? THEN 3
                WHEN "lastScan"."status" IS NULL THEN 4
                WHEN "unresolved"."count" > 0 THEN 1
                ELSE 5
              END ${direction}`,
              [SecretScanningScanStatus.Failed, SecretScanningScanStatus.Scanning, SecretScanningScanStatus.Queued]
            )
            .orderBy("unresolvedFindings", direction === "asc" ? "desc" : "asc");
          break;
        case SecretScanningResourceOrderBy.LastScanned:
          void resourcesQuery.orderByRaw(`"lastStartedScan"."startedAt" ${direction} NULLS LAST`);
          break;
        case SecretScanningResourceOrderBy.Name:
        default:
          void resourcesQuery.orderByRaw(`LOWER(??) ${direction}`, [`${TableName.SecretScanningResource}.name`]);
      }

      // A unique tiebreaker keeps rows from repeating or vanishing across pages when sort values tie.
      void resourcesQuery.orderBy(`${TableName.SecretScanningResource}.id`, direction).offset(offset).limit(limit);

      const countQuery = baseQuery
        .clone()
        .count({ count: `${TableName.SecretScanningResource}.id` })
        .first();

      const [resources, countResult] = await Promise.all([resourcesQuery, countQuery]);

      return {
        resources: resources as (TResourceRecord & TResourceDetails)[],
        totalCount: toCount(countResult?.count)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "SearchSecretScanningResources" });
    }
  }

  async listByDataSourceIdForUpdate({
    dataSourceId,
    externalId
  }: {
    dataSourceId: string;
    externalId?: string;
  }): Promise<Resource[]> {
    const trx = requireTransaction(this.connection, "Locking resources");
    try {
      const rows = await trx(TableName.SecretScanningResource)
        .where({ dataSourceId, ...(externalId && { externalId }) })
        .orderBy("id")
        .forUpdate();
      return rows.map((row) => Resource.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSecretScanningResourcesForUpdate" });
    }
  }

  async upsertMany(resources: Resource[]): Promise<Resource[]> {
    try {
      const saved: Resource[] = [];
      for (const chunk of chunkArray(resources, UPSERT_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const rows = await this.connection
          .writer()(TableName.SecretScanningResource)
          .insert(chunk.map(({ id, externalId, name, dataSourceId }) => ({ id, externalId, name, dataSourceId })))
          .onConflict(["externalId", "dataSourceId"])
          .merge(["name"])
          .returning("*");
        saved.push(...rows.map((row) => Resource.restore(row)));
      }
      return saved;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpsertSecretScanningResources" });
    }
  }

  async saveName({ id, name }: Resource): Promise<Resource | null> {
    try {
      const [row] = await this.connection
        .writer()(TableName.SecretScanningResource)
        .where({ id })
        .update({ name })
        .returning("*");
      return row ? Resource.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "SaveSecretScanningResourceName" });
    }
  }

  async deleteById(id: string): Promise<void> {
    try {
      await this.connection.writer()(TableName.SecretScanningResource).where({ id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteSecretScanningResource" });
    }
  }
}
