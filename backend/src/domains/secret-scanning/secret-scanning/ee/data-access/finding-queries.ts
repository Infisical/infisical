import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { selectAllTableCols } from "@app/lib/knex";
import { OrderByDirection } from "@app/lib/types";

import { Finding } from "../models/finding";
import { SecretScanningFindingOrderBy } from "../models/secret-scanning-enums";
import { TFindingFilter } from "../services/dependencies";

type TFindingFilters = Pick<TFindingFilter, "status" | "dataSourceId" | "resourceId" | "scanId">;

type TLocationFilter = { resourceId?: string; dataSourceId?: string; scanId?: string };

// For an EXISTS inside a query over findings.
export const selectLocationsOfFinding = (
  subQuery: Knex.QueryBuilder,
  { resourceId, dataSourceId, scanId }: TLocationFilter = {}
) => {
  void subQuery
    .select(`${TableName.SecretScanningFindingLocation}.id`)
    .from(TableName.SecretScanningFindingLocation)
    .whereRaw("?? = ??", [
      `${TableName.SecretScanningFindingLocation}.findingId`,
      `${TableName.SecretScanningFinding}.id`
    ]);
  if (resourceId) void subQuery.where(`${TableName.SecretScanningFindingLocation}.resourceId`, resourceId);
  if (dataSourceId) {
    void subQuery.whereIn(`${TableName.SecretScanningFindingLocation}.resourceId`, (resources) => {
      void resources.select("id").from(TableName.SecretScanningResource).where({ dataSourceId });
    });
  }
  if (scanId) void subQuery.where(`${TableName.SecretScanningFindingLocation}.scanId`, scanId);
};

// A finding with no locations, saved before they existed, is in the resource it names.
export const whereFindingInResource = (
  query: Knex.QueryBuilder,
  scope: { resourceId: string } | { dataSourceId: string }
) => {
  void query.where((inScope) => {
    void inScope
      .whereExists((subQuery) => selectLocationsOfFinding(subQuery, scope))
      .orWhere((unlocated) => {
        if ("resourceId" in scope) {
          void unlocated.where(`${TableName.SecretScanningFinding}.resourceId`, scope.resourceId);
        } else {
          void unlocated.whereIn(`${TableName.SecretScanningFinding}.resourceId`, (resources) => {
            void resources
              .select("id")
              .from(TableName.SecretScanningResource)
              .where({ dataSourceId: scope.dataSourceId });
          });
        }
        void unlocated.whereNotExists((subQuery) => selectLocationsOfFinding(subQuery));
      });
  });
};

export const placedFindings = (db: Knex): Knex.QueryBuilder => {
  return db(TableName.SecretScanningFinding)
    .join(
      TableName.SecretScanningResource,
      `${TableName.SecretScanningResource}.id`,
      `${TableName.SecretScanningFinding}.resourceId`
    )
    .join(
      TableName.SecretScanningDataSource,
      `${TableName.SecretScanningDataSource}.id`,
      `${TableName.SecretScanningResource}.dataSourceId`
    );
};

// The filtered resource (or the scan's) comes first in `resources`, so a link from its alert or pull request check
// opens on it.
export const findingsWithDetails = (
  db: Knex,
  { resourceId, dataSourceId, scanId }: TFindingFilters = {}
): Knex.QueryBuilder => {
  return placedFindings(db)
    .select(selectAllTableCols(TableName.SecretScanningFinding))
    .select(
      db.ref("projectId").withSchema(TableName.SecretScanningDataSource),
      db.ref("id").withSchema(TableName.SecretScanningDataSource).as("dataSourceId"),
      db.ref("name").withSchema(TableName.SecretScanningDataSource).as("dataSourceName"),
      db.ref("type").withSchema(TableName.SecretScanningDataSource).as("dataSourceType"),
      db.ref("name").withSchema(TableName.SecretScanningResource).as("resourceName"),
      db.raw(`(SELECT count(*)::int FROM ?? WHERE ?? = ??) AS "locationCount"`, [
        TableName.SecretScanningFindingLocation,
        `${TableName.SecretScanningFindingLocation}.findingId`,
        `${TableName.SecretScanningFinding}.id`
      ]),
      db.raw(
        `COALESCE(
           (
             SELECT json_agg(
               json_build_object(
                 'id', r.id, 'name', r.name, 'dataSourceId', ds.id, 'dataSourceName', ds.name,
                 'dataSourceType', ds.type, 'locationCount', lc.count
               )
               ORDER BY r.id = COALESCE(?::uuid, (SELECT s."resourceId" FROM ?? AS s WHERE s.id = ?::uuid)) DESC NULLS LAST,
                 ds.id = ?::uuid DESC NULLS LAST, lc.count DESC, r.name, r.id
             )
             FROM (SELECT l."resourceId", count(*)::int AS count FROM ?? AS l WHERE l."findingId" = ?? GROUP BY l."resourceId") AS lc
             JOIN ?? AS r ON r.id = lc."resourceId"
             JOIN ?? AS ds ON ds.id = r."dataSourceId"
           ),
           json_build_array(json_build_object(
             'id', ??, 'name', ??, 'dataSourceId', ??, 'dataSourceName', ??, 'dataSourceType', ??, 'locationCount', 0
           ))
         ) AS "resources"`,
        [
          resourceId ?? null,
          TableName.SecretScanningScan,
          scanId ?? null,
          dataSourceId ?? null,
          TableName.SecretScanningFindingLocation,
          `${TableName.SecretScanningFinding}.id`,
          TableName.SecretScanningResource,
          TableName.SecretScanningDataSource,
          `${TableName.SecretScanningResource}.id`,
          `${TableName.SecretScanningResource}.name`,
          `${TableName.SecretScanningDataSource}.id`,
          `${TableName.SecretScanningDataSource}.name`,
          `${TableName.SecretScanningDataSource}.type`
        ] as Knex.RawBinding[]
      )
    );
};

export const applyFindingFilters = (
  query: Knex.QueryBuilder,
  projectId: string,
  { status, dataSourceId, resourceId, scanId }: TFindingFilters
): Knex.QueryBuilder => {
  void query.where(`${TableName.SecretScanningDataSource}.projectId`, projectId);
  if (status) void query.where(`${TableName.SecretScanningFinding}.status`, status);
  if (resourceId) whereFindingInResource(query, { resourceId });
  if (dataSourceId) whereFindingInResource(query, { dataSourceId });
  // The findings the scan found a new location of.
  if (scanId) void query.whereExists((subQuery) => selectLocationsOfFinding(subQuery, { scanId }));
  return query;
};

export const applyFindingOrder = (
  query: Knex.QueryBuilder,
  orderBy: SecretScanningFindingOrderBy,
  orderDirection: OrderByDirection
): Knex.QueryBuilder => {
  const direction = orderDirection === OrderByDirection.ASC ? "asc" : "desc";

  switch (orderBy) {
    case SecretScanningFindingOrderBy.Rule:
      void query.orderBy(`${TableName.SecretScanningFinding}.rule`, direction);
      break;
    case SecretScanningFindingOrderBy.ResourceName:
      void query.orderBy(`${TableName.SecretScanningResource}.name`, direction);
      break;
    case SecretScanningFindingOrderBy.Author:
      void query.orderByRaw(`??->>'author' ${direction}`, [`${TableName.SecretScanningFinding}.details`]);
      break;
    case SecretScanningFindingOrderBy.Status:
      void query.orderByRaw(
        `CASE ?? ${Finding.STATUS_DISPLAY_ORDER.map(() => "WHEN ? THEN ?").join(" ")} END ${direction}`,
        [
          `${TableName.SecretScanningFinding}.status`,
          ...Finding.STATUS_DISPLAY_ORDER.flatMap((status, index) => [status, index])
        ]
      );
      break;
    case SecretScanningFindingOrderBy.CreatedAt:
      void query.orderBy(`${TableName.SecretScanningFinding}.createdAt`, direction);
      break;
    case SecretScanningFindingOrderBy.LocationCount:
      void query.orderByRaw(`(SELECT count(*) FROM ?? AS l WHERE l."findingId" = ??) ${direction}`, [
        TableName.SecretScanningFindingLocation,
        `${TableName.SecretScanningFinding}.id`
      ]);
      break;
    case SecretScanningFindingOrderBy.LastDetectedAt:
    default:
      void query.orderBy(`${TableName.SecretScanningFinding}.lastDetectedAt`, direction);
  }

  // A unique tiebreaker keeps rows from repeating or vanishing across pages when sort values tie.
  return query.orderBy(`${TableName.SecretScanningFinding}.id`, direction);
};
