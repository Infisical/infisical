import { TableName, TSecretScanningScans } from "@app/db/schemas";
import { inList, ReadFrom, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";
import { selectAllTableCols, sqlNestRelationships } from "@app/lib/knex";

import { Scan, TScanRecord, TScanTransition } from "../models/scan";
import {
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../models/secret-scanning-enums";
import { TAlertScan, TPlacedScan, TScanDetails, TScanStore } from "../services/dependencies";

// Keeps an insert under the 65,535 values Postgres takes in one statement.
const INSERT_CHUNK_SIZE = 5000;

const toScan = (row: TSecretScanningScans) => Scan.restore(row as TScanRecord);

type TPlacedScanRow = TSecretScanningScans & { resourceName: string; dataSourceId: string };

const toPlacedScans = (rows: unknown[]): TPlacedScan[] =>
  (rows as TPlacedScanRow[]).map((row) => ({
    scan: toScan(row),
    resourceName: row.resourceName,
    dataSourceId: row.dataSourceId
  }));

type TScanFindingRow = TSecretScanningScans & {
  findingId: string | null;
  findingStatus: SecretScanningFindingStatus;
  resourceName: string;
};

export class ScanStore implements TScanStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<Scan | null> {
    try {
      const row = await this.connection.reader(options)(TableName.SecretScanningScan).where({ id }).first();
      return row ? toScan(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretScanningScanById" });
    }
  }

  async listByDataSourceId(dataSourceId: string, options?: TReadOptions): Promise<Scan[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.SecretScanningScan)
        .join(
          TableName.SecretScanningResource,
          `${TableName.SecretScanningResource}.id`,
          `${TableName.SecretScanningScan}.resourceId`
        )
        .where(`${TableName.SecretScanningResource}.dataSourceId`, dataSourceId)
        .select(selectAllTableCols(TableName.SecretScanningScan))) as TSecretScanningScans[];
      return rows.map(toScan);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSecretScanningScansByDataSourceId" });
    }
  }

  async listWithDetailsByDataSourceId(
    dataSourceId: string,
    options?: TReadOptions
  ): Promise<(TScanRecord & TScanDetails)[]> {
    try {
      const db = this.connection.reader(options);
      const rows = (await db(TableName.SecretScanningScan)
        .join(
          TableName.SecretScanningResource,
          `${TableName.SecretScanningResource}.id`,
          `${TableName.SecretScanningScan}.resourceId`
        )
        .where(`${TableName.SecretScanningResource}.dataSourceId`, dataSourceId)
        .leftJoin(
          TableName.SecretScanningFindingLocation,
          `${TableName.SecretScanningFindingLocation}.scanId`,
          `${TableName.SecretScanningScan}.id`
        )
        .leftJoin(
          TableName.SecretScanningFinding,
          `${TableName.SecretScanningFinding}.id`,
          `${TableName.SecretScanningFindingLocation}.findingId`
        )
        .select(selectAllTableCols(TableName.SecretScanningScan))
        .select(
          db.ref("status").withSchema(TableName.SecretScanningFinding).as("findingStatus"),
          db.ref("id").withSchema(TableName.SecretScanningFinding).as("findingId"),
          db.ref("name").withSchema(TableName.SecretScanningResource).as("resourceName")
        )) as unknown as TScanFindingRow[];

      const scans = sqlNestRelationships({
        data: rows,
        key: "id",
        parentMapper: (row) => ({ ...toScan(row).toJSON(), resourceName: row.resourceName }),
        childrenMapper: [
          {
            key: "findingId",
            label: "findings" as const,
            mapper: ({ findingStatus }) => ({ status: findingStatus })
          }
        ]
      });

      return scans.map(({ findings, ...scan }) => {
        const unresolvedFindings = findings.filter(
          ({ status }) => status === SecretScanningFindingStatus.Unresolved
        ).length;
        return { ...scan, unresolvedFindings, resolvedFindings: findings.length - unresolvedFindings };
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSecretScanningScansWithDetails" });
    }
  }

  async listInFlightFullScans(resourceIds: string[], options?: TReadOptions): Promise<Scan[]> {
    try {
      const db = this.connection.reader(options);
      const rows = await db(TableName.SecretScanningScan)
        .where({ type: SecretScanningScanType.Historical })
        .where(inList(db, "resourceId", resourceIds, "uuid"))
        .whereIn("status", [...Scan.IN_FLIGHT_STATUSES]);
      return rows.map(toScan);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSecretScanningInFlightFullScans" });
    }
  }

  async listStuck({ before, limit }: { before: Date; limit: number }): Promise<TPlacedScan[]> {
    try {
      const rows = await this.placedScansQuery()
        // A realtime scan still queued this long lost its job: nothing redelivers it, unlike a queued full scan.
        .where((qb) => {
          void qb
            .where(`${TableName.SecretScanningScan}.status`, SecretScanningScanStatus.Scanning)
            .orWhere((queued) => {
              void queued
                .where(`${TableName.SecretScanningScan}.status`, SecretScanningScanStatus.Queued)
                .where(`${TableName.SecretScanningScan}.type`, SecretScanningScanType.Realtime);
            });
        })
        // A batched full scan outlives any single scan timeout, so this measures the time since it last made progress,
        // not since it started. A row with no progress falls back to its start and then its creation, so it is found too.
        .whereRaw(`COALESCE(??, ??, ??) < ?`, [
          `${TableName.SecretScanningScan}.progressUpdatedAt`,
          `${TableName.SecretScanningScan}.startedAt`,
          `${TableName.SecretScanningScan}.createdAt`,
          before
        ])
        .limit(limit);
      return toPlacedScans(rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListStuckSecretScanningScans" });
    }
  }

  async listFullScansQueuedBefore({ before, limit }: { before: Date; limit: number }): Promise<TPlacedScan[]> {
    try {
      const rows = await this.placedScansQuery()
        .where(`${TableName.SecretScanningScan}.status`, SecretScanningScanStatus.Queued)
        .where(`${TableName.SecretScanningScan}.type`, SecretScanningScanType.Historical)
        .where(`${TableName.SecretScanningScan}.createdAt`, "<", before)
        .limit(limit);
      return toPlacedScans(rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListQueuedSecretScanningFullScans" });
    }
  }

  async listForAlert({
    projectId,
    dataSourceId,
    scanIds,
    scanTriggers
  }: {
    projectId: string;
    dataSourceId: string;
    scanIds: string[];
    scanTriggers?: SecretScanningScanTrigger[];
  }): Promise<TAlertScan[]> {
    if (!scanIds.length) return [];
    try {
      const db = this.connection.reader({ readFrom: ReadFrom.Primary });
      const query = db(TableName.SecretScanningScan)
        .join(
          TableName.SecretScanningResource,
          `${TableName.SecretScanningScan}.resourceId`,
          `${TableName.SecretScanningResource}.id`
        )
        .join(
          TableName.SecretScanningDataSource,
          `${TableName.SecretScanningResource}.dataSourceId`,
          `${TableName.SecretScanningDataSource}.id`
        )
        .whereIn(`${TableName.SecretScanningScan}.id`, scanIds)
        .where(`${TableName.SecretScanningDataSource}.projectId`, projectId)
        .where(`${TableName.SecretScanningDataSource}.id`, dataSourceId)
        .select(
          db.ref("id").withSchema(TableName.SecretScanningScan).as("scanId"),
          db.ref("type").withSchema(TableName.SecretScanningScan).as("scanType"),
          db.ref("trigger").withSchema(TableName.SecretScanningScan).as("scanTrigger"),
          db.ref("name").withSchema(TableName.SecretScanningResource).as("resourceName"),
          db.ref("id").withSchema(TableName.SecretScanningDataSource).as("dataSourceId"),
          db.ref("name").withSchema(TableName.SecretScanningDataSource).as("dataSourceName"),
          db.ref("type").withSchema(TableName.SecretScanningDataSource).as("dataSourceType")
        );
      if (scanTriggers) void query.whereIn(`${TableName.SecretScanningScan}.trigger`, scanTriggers);
      return (await query) as TAlertScan[];
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSecretScanningScansForAlert" });
    }
  }

  async insertMany(scans: Scan[]): Promise<Scan[]> {
    try {
      const saved: Scan[] = [];
      for (const chunk of chunkArray(scans, INSERT_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const rows = await this.connection
          .writer()(TableName.SecretScanningScan)
          .insert(
            chunk.map((scan) => {
              const { id, status, type, resourceId, trigger, triggeredByUserId, metadata } = scan.toJSON();
              return { id, status, type, resourceId, trigger, triggeredByUserId, metadata };
            })
          )
          .returning("*");
        saved.push(...rows.map(toScan));
      }
      return saved;
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertSecretScanningScans" });
    }
  }

  async transition(scanId: string, { fromStatuses, set }: TScanTransition): Promise<boolean> {
    try {
      const updated = await this.connection
        .writer()(TableName.SecretScanningScan)
        .where({ id: scanId })
        .whereIn("status", [...fromStatuses])
        .update(set);
      return updated > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "TransitionSecretScanningScan" });
    }
  }

  private placedScansQuery() {
    const db = this.connection.reader({ readFrom: ReadFrom.Primary });
    return db(TableName.SecretScanningScan)
      .join(
        TableName.SecretScanningResource,
        `${TableName.SecretScanningResource}.id`,
        `${TableName.SecretScanningScan}.resourceId`
      )
      .select(selectAllTableCols(TableName.SecretScanningScan))
      .select(
        db.ref("name").withSchema(TableName.SecretScanningResource).as("resourceName"),
        db.ref("dataSourceId").withSchema(TableName.SecretScanningResource)
      )
      .orderBy(`${TableName.SecretScanningScan}.createdAt`, "asc");
  }
}
