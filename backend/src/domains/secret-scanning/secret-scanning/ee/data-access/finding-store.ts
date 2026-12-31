import { Knex } from "knex";

import { TableName, TSecretScanningFindings } from "@app/db/schemas";
import { ReadFrom, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";
import { selectAllTableCols } from "@app/lib/knex";

import { Finding, TFindingRecord, TFindingTriageChanges } from "../models/finding";
import {
  blindIndexByUnindexedFindingId,
  firstRowByValue,
  oldestFindingByBlindIndex,
  selectNewLocationRows,
  TFindingState,
  toScannedLocations,
  valueKeyOf
} from "../models/finding-merge";
import { TFindingLocationRow, TReopenedFinding, TScannedLocation } from "../models/scan-match";
import { SecretScanningFindingStatus, SecretScanningScanStatus } from "../models/secret-scanning-enums";
import {
  TFindingFilter,
  TFindingLocation,
  TFindingScope,
  TFindingStore,
  TFindingWithDetails,
  TScanCounts
} from "../services/dependencies";
import {
  applyFindingFilters,
  applyFindingOrder,
  findingsWithDetails,
  placedFindings,
  selectLocationsOfFinding,
  whereFindingInResource
} from "./finding-queries";
import { requireTransaction } from "./require-transaction";
import { SECRET_SCANNING_LOCK_IDS } from "./secret-scanning-locks";
import { mergeUnindexedFindings } from "./unindexed-finding-merge";

// Keeps a statement under the 65,535 values Postgres takes, however many findings a scan reports.
const CHUNK_SIZE = 1000;
const DETACH_STATEMENT_TIMEOUT_MS = 60_000;

const toFinding = (row: TSecretScanningFindings) => Finding.restore(row as TFindingRecord);

const findLocatedFindingIds = async (
  trx: Knex,
  resourceId: string,
  rows: TFindingLocationRow[]
): Promise<Map<string, string>> => {
  const findingIdByFingerprint = new Map<string, string>();
  for (const chunk of chunkArray([...new Set(rows.map(({ fingerprint }) => fingerprint))], CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    const locations = await trx(TableName.SecretScanningFindingLocation)
      .where({ resourceId })
      .whereIn("fingerprint", chunk)
      .select("fingerprint", "findingId");
    locations.forEach(({ fingerprint, findingId }) => findingIdByFingerprint.set(fingerprint, findingId));
  }
  return findingIdByFingerprint;
};

const selectUnindexed = async (trx: Knex, findingIds: string[]): Promise<Set<string>> => {
  const unindexedIds = new Set<string>();
  for (const chunk of chunkArray(findingIds, CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    const findings = await trx(TableName.SecretScanningFinding)
      .whereIn("id", chunk)
      .whereNull("secretFindingBlindIndex")
      .select("id");
    findings.forEach(({ id }) => unindexedIds.add(id));
  }
  return unindexedIds;
};

const findStates = async (trx: Knex, findingIds: string[]): Promise<Map<string, TFindingState>> => {
  const findingById = new Map<string, TFindingState>();
  for (const chunk of chunkArray(findingIds, CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    const findings = (await trx(TableName.SecretScanningFinding)
      .whereIn("id", chunk)
      .select("id", "status")) as TFindingState[];
    findings.forEach((finding) => findingById.set(finding.id, finding));
  }
  return findingById;
};

const findByBlindIndexes = async (
  trx: Knex,
  projectId: string,
  blindIndexes: string[]
): Promise<Map<string, TFindingState>> => {
  const findings: (TFindingState & { secretFindingBlindIndex: string })[] = [];
  for (const chunk of chunkArray(blindIndexes, CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    const rows = (await trx(TableName.SecretScanningFinding)
      .whereIn("resourceId", (projectResources) => {
        void projectResources
          .select(`${TableName.SecretScanningResource}.id`)
          .from(TableName.SecretScanningResource)
          .join(
            TableName.SecretScanningDataSource,
            `${TableName.SecretScanningDataSource}.id`,
            `${TableName.SecretScanningResource}.dataSourceId`
          )
          .where(`${TableName.SecretScanningDataSource}.projectId`, projectId);
      })
      .whereIn("secretFindingBlindIndex", chunk)
      .orderBy("createdAt")
      .orderBy("id")
      .select("id", "status", "secretFindingBlindIndex")) as typeof findings;
    findings.push(...rows);
  }
  return oldestFindingByBlindIndex(findings);
};

const CREATED_COLUMNS = ["id", "status", "secretFindingBlindIndex", "fingerprint"] as const;
type TCreatedFinding = Pick<TFindingRecord, (typeof CREATED_COLUMNS)[number]>;

const insertFindings = async (trx: Knex, findings: Finding[]): Promise<TCreatedFinding[]> => {
  const created: TCreatedFinding[] = [];
  for (const chunk of chunkArray(findings, CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    const rows = await trx(TableName.SecretScanningFinding)
      .insert(
        chunk.map((finding) => {
          const { createdAt, updatedAt, ...columns } = finding.toJSON();
          return columns;
        })
      )
      .returning(CREATED_COLUMNS);
    created.push(...(rows as TCreatedFinding[]));
  }
  return created;
};

// Refreshes the statuses in `findingByValue` and returns the findings it reopened.
const markDetected = async (
  trx: Knex,
  findingByValue: Map<string, TFindingState>,
  now: Date
): Promise<TReopenedFinding[]> => {
  const { fromStatuses, set } = Finding.reopenByScan();
  const reopenedFindings: TReopenedFinding[] = [];

  // Locked in id order, as everything else that locks several findings does, so two writers can't each hold a
  // finding the other is waiting for.
  const lockOrder = [...new Set([...findingByValue.values()].map(({ id }) => id))].sort();

  for (const chunk of chunkArray(lockOrder, CHUNK_SIZE)) {
    // Triage doesn't take the advisory lock, so a status read earlier can predate one. Read under the row lock, which
    // holds until commit, so the status returned is the one the pull request check has to see.
    // eslint-disable-next-line no-await-in-loop
    const locked = (await trx(TableName.SecretScanningFinding)
      .whereIn("id", chunk)
      .orderBy("id")
      .forUpdate()
      .select("id", "status")) as TFindingState[];

    const statusById = new Map(locked.map(({ id, status }) => [id, status]));
    findingByValue.forEach(({ id }, value) => {
      const status = statusById.get(id);
      if (status) findingByValue.set(value, { id, status });
    });

    // eslint-disable-next-line no-await-in-loop
    await trx(TableName.SecretScanningFinding).whereIn("id", chunk).update({ lastDetectedAt: now });

    // eslint-disable-next-line no-await-in-loop
    const reopened = await trx(TableName.SecretScanningFinding)
      .whereIn("id", chunk)
      .whereIn("status", [...fromStatuses])
      .update(set)
      .returning(["id", "rule"]);
    reopenedFindings.push(...reopened);
  }

  return reopenedFindings;
};

const detach = async (trx: Knex, scope: TFindingScope, limit?: number): Promise<number> => {
  // Only this lock, never a resource's: scans take a resource's lock and then this one, so waiting on a resource's
  // lock while holding this one could deadlock with them.
  await trx.raw("SELECT pg_advisory_xact_lock(?)", [SECRET_SCANNING_LOCK_IDS.findingValues(scope.projectId)]);

  // Read under the lock, which a scan holds while it saves a resource's findings, so no resource with findings is
  // missed and left to the cascade.
  const resourceIds =
    "resourceIds" in scope
      ? scope.resourceIds
      : (await trx(TableName.SecretScanningResource).where({ dataSourceId: scope.dataSourceId }).select("id")).map(
          ({ id }) => id
        );
  if (!resourceIds.length) return 0;

  const findingsQuery = trx(TableName.SecretScanningFinding)
    .where((qb) => {
      void qb.whereRaw("?? = ANY(?::uuid[])", ["resourceId", resourceIds]).orWhereIn("id", (locations) => {
        void locations
          .select("findingId")
          .from(TableName.SecretScanningFindingLocation)
          .whereRaw("?? = ANY(?::uuid[])", ["resourceId", resourceIds]);
      });
    })
    .orderBy("id")
    .forUpdate()
    .select("id");
  if (limit) void findingsQuery.limit(limit);
  const findingIds = (await findingsQuery).map(({ id }) => id);
  if (!findingIds.length) return 0;

  await trx(TableName.SecretScanningFindingLocation)
    .whereRaw("?? = ANY(?::uuid[])", ["resourceId", resourceIds])
    .whereRaw("?? = ANY(?::uuid[])", ["findingId", findingIds])
    .delete();

  await trx(TableName.SecretScanningFinding)
    .whereRaw("?? = ANY(?::uuid[])", [`${TableName.SecretScanningFinding}.id`, findingIds])
    .whereNotExists((subQuery) => selectLocationsOfFinding(subQuery))
    .delete();

  await trx.raw(
    `UPDATE ?? AS f
     SET "resourceId" = l."resourceId", "scanId" = l."scanId", fingerprint = l.fingerprint, details = l.details
     FROM (
       SELECT DISTINCT ON (l."findingId") l."findingId", l."resourceId", l."scanId", l.fingerprint, l.details
       FROM ?? AS l
       JOIN ?? AS s ON s.id = l."scanId"
       WHERE l."findingId" = ANY(?::uuid[])
       ORDER BY l."findingId", (s.status = ?) DESC, l."createdAt", l.id
     ) AS l
     WHERE f.id = l."findingId" AND f."resourceId" = ANY(?::uuid[])`,
    [
      TableName.SecretScanningFinding,
      TableName.SecretScanningFindingLocation,
      TableName.SecretScanningScan,
      findingIds,
      SecretScanningScanStatus.Completed,
      resourceIds
    ]
  );

  return findingIds.length;
};

export class FindingStore implements TFindingStore {
  constructor(private readonly connection: TStoreConnection) {}

  async persistLocations({
    projectId,
    resourceId,
    scanId,
    rows
  }: {
    projectId: string;
    resourceId: string;
    scanId: string;
    rows: TFindingLocationRow[];
  }): Promise<{ scannedLocations: TScannedLocation[]; reopenedFindings: TReopenedFinding[] }> {
    const trx = requireTransaction(this.connection, "Saving finding locations");
    try {
      // A diff scan can overlap a full scan of the same resource. Without this, both could miss a value's finding and
      // each create one, splitting the value in two, since nothing else keeps one finding per value; or both could take
      // one location as new, and the second would fail on the locations' unique index.
      await trx.raw("SELECT pg_advisory_xact_lock(?)", [SECRET_SCANNING_LOCK_IDS.findingLocations(resourceId)]);

      const findingIdByFingerprint = await findLocatedFindingIds(trx, resourceId, rows);
      const newRows = selectNewLocationRows(rows, findingIdByFingerprint);
      const newRowByValue = firstRowByValue(newRows);
      const newBlindIndexes = [...newRowByValue.values()].flatMap(({ secretFindingBlindIndex }) =>
        secretFindingBlindIndex ? [secretFindingBlindIndex] : []
      );
      const blindIndexByFindingId = blindIndexByUnindexedFindingId({
        rows,
        findingIdByFingerprint,
        unindexedFindingIds: await selectUnindexed(trx, [...new Set(findingIdByFingerprint.values())])
      });
      const lookupBlindIndexes = [...new Set([...newBlindIndexes, ...blindIndexByFindingId.values()])];

      // A value's finding spans the project's resources, so scans of two resources could each miss it and create one
      // without this. Taken before anything is written, so a scan waiting here holds no row lock that a resource delete
      // holding this lock would wait on.
      if (lookupBlindIndexes.length) {
        await trx.raw("SELECT pg_advisory_xact_lock(?)", [SECRET_SCANNING_LOCK_IDS.findingValues(projectId)]);
      }

      const existingFindingByBlindIndex = await findByBlindIndexes(trx, projectId, lookupBlindIndexes);
      const { findingByBlindIndex, mergedIntoById, reopenedFindings } = blindIndexByFindingId.size
        ? await mergeUnindexedFindings(trx, {
            scanId,
            blindIndexByFindingId,
            findingByBlindIndex: existingFindingByBlindIndex
          })
        : {
            findingByBlindIndex: existingFindingByBlindIndex,
            mergedIntoById: new Map<string, string>(),
            reopenedFindings: []
          };

      // Only values with a new location reopen their finding or count as detected, so the lookup above doesn't decide it.
      const findingByValue = new Map<string, TFindingState>();
      newBlindIndexes.forEach((blindIndex) => {
        const finding = findingByBlindIndex.get(blindIndex);
        if (finding) findingByValue.set(blindIndex, finding);
      });

      const now = new Date();
      const rowsWithoutFinding = [...newRowByValue.values()].filter((row) => !findingByValue.has(valueKeyOf(row)));
      const created = await insertFindings(
        trx,
        rowsWithoutFinding.map((row) => Finding.create({ ...row, resourceId, scanId }, now))
      );
      created.forEach((finding) => findingByValue.set(valueKeyOf(finding), { id: finding.id, status: finding.status }));

      reopenedFindings.push(...(await markDetected(trx, findingByValue, now)));

      for (const chunk of chunkArray(newRows, CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        await trx(TableName.SecretScanningFindingLocation).insert(
          chunk.map((row) => ({
            findingId: findingByValue.get(valueKeyOf(row))!.id,
            resourceId,
            scanId,
            fingerprint: row.fingerprint,
            rule: row.rule,
            details: row.details
          }))
        );
      }

      const locatedFindingIds = [...findingIdByFingerprint.values()].map((id) => mergedIntoById.get(id) ?? id);
      const scannedLocations = toScannedLocations({
        rows,
        findingIdByFingerprint,
        mergedIntoById,
        findingById: await findStates(trx, [...new Set(locatedFindingIds)]),
        findingByValue,
        reopenedFindings
      });

      return { scannedLocations, reopenedFindings };
    } catch (error) {
      throw new DatabaseError({ error, name: "PersistSecretScanningFindingLocations" });
    }
  }

  async detachResources(scope: TFindingScope): Promise<void> {
    const trx = requireTransaction(this.connection, "Detaching findings");
    try {
      await detach(trx, scope);
    } catch (error) {
      throw new DatabaseError({ error, name: "DetachSecretScanningFindingResources" });
    }
  }

  async detachResourcesBatch(scope: TFindingScope, limit: number): Promise<number> {
    const trx = requireTransaction(this.connection, "Detaching findings");
    try {
      await trx.raw(`SET LOCAL statement_timeout = ${DETACH_STATEMENT_TIMEOUT_MS}`);
      return await detach(trx, scope, limit);
    } catch (error) {
      throw new DatabaseError({ error, name: "DetachSecretScanningFindingResourcesBatch" });
    }
  }

  async findByIdOrLocationIdForUpdate(id: string): Promise<Finding | null> {
    const trx = requireTransaction(this.connection, "Locking a finding");
    try {
      const row = await trx(TableName.SecretScanningFinding)
        .where((byIdOrLocationId) => {
          void byIdOrLocationId.where("id", id).orWhereIn("id", (locations) => {
            void locations.select("findingId").from(TableName.SecretScanningFindingLocation).where({ id });
          });
        })
        .orderBy("id")
        .forUpdate()
        .first();
      return row ? toFinding(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretScanningFindingForUpdate" });
    }
  }

  async listByIdsOrLocationIdsForUpdate({
    resourceId,
    ids
  }: {
    resourceId: string;
    ids: string[];
  }): Promise<Finding[]> {
    const trx = requireTransaction(this.connection, "Locking findings");
    try {
      const rows = await trx(TableName.SecretScanningFinding)
        .where((qb) => {
          void qb
            .where((byFindingId) => {
              void byFindingId.whereRaw("?? = ANY(?::uuid[])", ["id", ids]);
              whereFindingInResource(byFindingId, { resourceId });
            })
            .orWhereIn("id", (locations) => {
              void locations
                .select("findingId")
                .from(TableName.SecretScanningFindingLocation)
                .whereRaw("?? = ANY(?::uuid[])", ["id", ids])
                .where({ resourceId });
            });
        })
        .orderBy("id")
        .forUpdate();
      return rows.map(toFinding);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSecretScanningFindingsForUpdate" });
    }
  }

  async saveTriage(findingIds: string[], changes: TFindingTriageChanges): Promise<void> {
    try {
      await this.connection.writer()(TableName.SecretScanningFinding).whereIn("id", findingIds).update(changes);
    } catch (error) {
      throw new DatabaseError({ error, name: "SaveSecretScanningFindingTriage" });
    }
  }

  // Counted from the saved rows, since another worker may have saved a resumed scan's earlier batches, and on the primary,
  // since a replica can miss the last one.
  async countByScanId(scanId: string): Promise<TScanCounts> {
    try {
      const db = this.connection.reader({ readFrom: ReadFrom.Primary });
      const [result] = (await db(TableName.SecretScanningFindingLocation)
        .join(
          TableName.SecretScanningFinding,
          `${TableName.SecretScanningFinding}.id`,
          `${TableName.SecretScanningFindingLocation}.findingId`
        )
        .where(`${TableName.SecretScanningFindingLocation}.scanId`, scanId)
        .select(
          db.raw("count(*) AS locations"),
          db.raw("count(DISTINCT ??) AS findings", [`${TableName.SecretScanningFinding}.id`]),
          db.raw("count(DISTINCT ??) FILTER (WHERE ?? = ?) AS unresolved", [
            `${TableName.SecretScanningFinding}.id`,
            `${TableName.SecretScanningFinding}.status`,
            SecretScanningFindingStatus.Unresolved
          ])
        )) as { locations: string; findings: string; unresolved: string }[];
      return {
        locations: toCount(result?.locations),
        findings: toCount(result?.findings),
        unresolvedFindings: toCount(result?.unresolved)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "CountSecretScanningFindingsByScanId" });
    }
  }

  // Counted by createdByScanId, never scanId, which detachResources points at another resource's scan. A finding that
  // took in an older one is no news, and a merge moves its createdAt back to before the scan began.
  async countNewUnresolvedByScanId(scanId: string): Promise<number> {
    try {
      const result = await this.connection
        .reader({ readFrom: ReadFrom.Primary })(TableName.SecretScanningFinding)
        .where({ createdByScanId: scanId, status: SecretScanningFindingStatus.Unresolved })
        .whereRaw(`"createdAt" >= (SELECT s."createdAt" FROM ?? AS s WHERE s.id = ?)`, [
          TableName.SecretScanningScan,
          scanId
        ])
        .count({ count: "*" })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountNewUnresolvedSecretScanningFindings" });
    }
  }

  async countByProjectId(
    { projectId, status }: { projectId: string; status?: SecretScanningFindingStatus },
    options?: TReadOptions
  ): Promise<number> {
    try {
      const result = (await applyFindingFilters(placedFindings(this.connection.reader(options)), projectId, { status })
        .count({ count: `${TableName.SecretScanningFinding}.id` })
        .first()) as { count: string } | undefined;
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountSecretScanningFindingsByProjectId" });
    }
  }

  async searchByProjectId(
    {
      projectId,
      filter: { orderBy, orderDirection, offset, limit, ...filters }
    }: { projectId: string; filter: TFindingFilter },
    options?: TReadOptions
  ): Promise<{ findings: TFindingWithDetails[]; totalCount: number }> {
    try {
      const db = this.connection.reader(options);
      const findingsQuery = applyFindingOrder(
        applyFindingFilters(findingsWithDetails(db, filters), projectId, filters),
        orderBy,
        orderDirection
      )
        .offset(offset)
        .limit(limit);
      const countQuery = applyFindingFilters(placedFindings(db), projectId, filters)
        .count({ count: `${TableName.SecretScanningFinding}.id` })
        .first();

      const [findings, countResult] = (await Promise.all([findingsQuery, countQuery])) as [
        TFindingWithDetails[],
        { count: string } | undefined
      ];
      return { findings, totalCount: toCount(countResult?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "SearchSecretScanningFindings" });
    }
  }

  async findByIdWithDetails(findingId: string, options?: TReadOptions): Promise<TFindingWithDetails | null> {
    try {
      const finding = (await findingsWithDetails(this.connection.reader(options))
        .where(`${TableName.SecretScanningFinding}.id`, findingId)
        .first()) as TFindingWithDetails | undefined;
      return finding ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretScanningFindingWithDetails" });
    }
  }

  async listLocations(
    { findingId, resourceId, offset, limit }: { findingId: string; resourceId?: string; offset: number; limit: number },
    options?: TReadOptions
  ): Promise<{ locations: (TFindingLocation & { resourceName: string })[]; totalCount: number }> {
    try {
      const db = this.connection.reader(options);
      const baseQuery = db(TableName.SecretScanningFindingLocation).where(
        `${TableName.SecretScanningFindingLocation}.findingId`,
        findingId
      );
      if (resourceId) void baseQuery.where(`${TableName.SecretScanningFindingLocation}.resourceId`, resourceId);

      const [locations, countResult] = await Promise.all([
        baseQuery
          .clone()
          .join(
            TableName.SecretScanningResource,
            `${TableName.SecretScanningResource}.id`,
            `${TableName.SecretScanningFindingLocation}.resourceId`
          )
          .select(selectAllTableCols(TableName.SecretScanningFindingLocation))
          .select(db.ref("name").withSchema(TableName.SecretScanningResource).as("resourceName"))
          .orderBy(`${TableName.SecretScanningFindingLocation}.createdAt`, "desc")
          .orderBy(`${TableName.SecretScanningFindingLocation}.id`, "desc")
          .offset(offset)
          .limit(limit),
        baseQuery.clone().count({ count: "*" }).first()
      ]);

      return {
        locations: locations as (TFindingLocation & { resourceName: string })[],
        totalCount: toCount(countResult?.count)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "ListSecretScanningFindingLocations" });
    }
  }

  async listScannedLocations({
    resourceId,
    fingerprints
  }: {
    resourceId: string;
    fingerprints: string[];
  }): Promise<TScannedLocation[]> {
    try {
      const db = this.connection.reader({ readFrom: ReadFrom.Primary });
      const locations: TScannedLocation[] = [];
      for (const chunk of chunkArray(fingerprints, CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const rows = (await db(TableName.SecretScanningFindingLocation)
          .join(
            TableName.SecretScanningFinding,
            `${TableName.SecretScanningFinding}.id`,
            `${TableName.SecretScanningFindingLocation}.findingId`
          )
          .where(`${TableName.SecretScanningFindingLocation}.resourceId`, resourceId)
          .whereIn(`${TableName.SecretScanningFindingLocation}.fingerprint`, chunk)
          .select(
            db.ref("id").withSchema(TableName.SecretScanningFinding),
            db.ref("status").withSchema(TableName.SecretScanningFinding),
            db.ref("fingerprint").withSchema(TableName.SecretScanningFindingLocation),
            db.ref("rule").withSchema(TableName.SecretScanningFindingLocation),
            db.ref("details").withSchema(TableName.SecretScanningFindingLocation)
          )) as Omit<TScannedLocation, "isNew">[];
        locations.push(...rows.map((row) => ({ ...row, isNew: false })));
      }
      return locations;
    } catch (error) {
      throw new DatabaseError({ error, name: "ListScannedSecretScanningLocations" });
    }
  }

  async listResourcesOfFindings(
    findingIds: string[],
    options?: TReadOptions
  ): Promise<{ findingId: string; id: string; name: string }[]> {
    if (!findingIds.length) return [];
    try {
      return (await this.connection
        .reader(options)(TableName.SecretScanningFindingLocation)
        .join(
          TableName.SecretScanningResource,
          `${TableName.SecretScanningResource}.id`,
          `${TableName.SecretScanningFindingLocation}.resourceId`
        )
        .whereRaw("?? = ANY(?::uuid[])", [`${TableName.SecretScanningFindingLocation}.findingId`, findingIds])
        .distinct(
          `${TableName.SecretScanningFindingLocation}.findingId`,
          `${TableName.SecretScanningResource}.id`,
          `${TableName.SecretScanningResource}.name`
        )) as { findingId: string; id: string; name: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "ListResourcesOfSecretScanningFindings" });
    }
  }
}
