import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TPkiDiscoveryConfigs, TPkiDiscoveryConfigsUpdate } from "@app/db/schemas";
import { PgSqlLock } from "@app/keystore/keystore";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { ormify } from "@app/lib/knex";

import {
  IN_FLIGHT_SCAN_STATUSES,
  lostScanCutoff,
  oldestRunStartingManualWait,
  scanQueuedAt,
  TScanRunRef,
  TScanState
} from "./pki-discovery-scan-run-fns";
import { PkiDiscoveryScanStatus } from "./pki-discovery-types";

const SCAN_QUEUED_AT = `COALESCE("lastScanQueuedAt", "updatedAt")`;

// When a job's scans last completed. lastFullScanAt is only set by a scan that could still make a manual scan wait.
export type TScanTimes = { lastCompletedAt: Date | null; lastFullScanAt: Date | null };

// A Pending claim no queue job is left to run. unchangedSince is when the job must have last been written for that still to
// hold: the previous release claims without touching lastScanQueuedAt, but every write moves updatedAt.
export type TAbandonedClaim = { discoveryId: string; claimedAt: Date; unchangedSince: Date };

export type TPkiDiscoveryConfigDALFactory = ReturnType<typeof pkiDiscoveryConfigDALFactory>;

export const pkiDiscoveryConfigDALFactory = (db: TDbClient) => {
  const pkiDiscoveryConfigOrm = ormify(db, TableName.PkiDiscoveryConfig);

  const findByProjectId = async (
    projectId: string,
    { offset = 0, limit = 25, search, tx }: { offset?: number; limit?: number; search?: string; tx?: Knex } = {}
  ) => {
    try {
      const knex = tx || db.replicaNode();

      let query = knex(TableName.PkiDiscoveryConfig)
        .select(`${TableName.PkiDiscoveryConfig}.*`)
        .select(
          knex.raw(`COALESCE((?), 0)::int as "certificatesFound"`, [
            knex(TableName.PkiDiscoveryScanHistory)
              .select("certificatesFoundCount")
              .where(
                `${TableName.PkiDiscoveryScanHistory}.discoveryConfigId`,
                knex.ref(`${TableName.PkiDiscoveryConfig}.id`)
              )
              .orderBy("createdAt", "desc")
              .limit(1)
          ])
        )
        .select(
          knex.raw(`COALESCE((?), 0)::int as "installationsFound"`, [
            knex(TableName.PkiDiscoveryScanHistory)
              .select("installationsFoundCount")
              .where(
                `${TableName.PkiDiscoveryScanHistory}.discoveryConfigId`,
                knex.ref(`${TableName.PkiDiscoveryConfig}.id`)
              )
              .orderBy("createdAt", "desc")
              .limit(1)
          ])
        )
        .where(`${TableName.PkiDiscoveryConfig}.projectId`, projectId)
        .orderBy(`${TableName.PkiDiscoveryConfig}.createdAt`, "desc")
        .offset(offset)
        .limit(limit);

      if (search) {
        const sanitizedSearch = sanitizeSqlLikeString(search);
        query = query.andWhere((qb) => {
          void qb.whereILike("name", `%${sanitizedSearch}%`).orWhereILike("description", `%${sanitizedSearch}%`);
        });
      }

      const docs = await query;
      return docs as (TPkiDiscoveryConfigs & { certificatesFound: number; installationsFound: number })[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI discovery configs by project ID" });
    }
  };

  const countByProjectId = async (projectId: string, { search, tx }: { search?: string; tx?: Knex } = {}) => {
    try {
      let query = (tx || db.replicaNode())(TableName.PkiDiscoveryConfig).where({ projectId }).count("id").first();

      if (search) {
        const sanitizedSearch = sanitizeSqlLikeString(search);
        query = query.andWhere((qb) => {
          void qb.whereILike("name", `%${sanitizedSearch}%`).orWhereILike("description", `%${sanitizedSearch}%`);
        });
      }

      const result = await query;
      return parseInt(String(result?.count || "0"), 10);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count PKI discovery configs by project ID" });
    }
  };

  const completedRunsOfJob = (knex: Knex) =>
    knex(TableName.PkiDiscoveryScanHistory)
      .where(
        `${TableName.PkiDiscoveryScanHistory}.discoveryConfigId`,
        knex.ref(`${TableName.PkiDiscoveryConfig}.id`) as unknown as string
      )
      .where(`${TableName.PkiDiscoveryScanHistory}.status`, PkiDiscoveryScanStatus.Completed);

  // Read from the history rather than the job's lastScannedAt: the previous release writes a failed scan's time there. Newest
  // by createdAt, which the (discoveryConfigId, createdAt) index serves, so it reads only the runs since that one.
  const newestCompletedAt = (knex: Knex) =>
    completedRunsOfJob(knex).select("completedAt").orderBy("createdAt", "desc").limit(1);

  const findScanTimes = async (discoveryIds: string[], tx: Knex): Promise<Map<string, TScanTimes>> => {
    if (discoveryIds.length === 0) return new Map();
    try {
      const rows: (TScanTimes & { id: string })[] = await tx(TableName.PkiDiscoveryConfig)
        .whereIn(`${TableName.PkiDiscoveryConfig}.id`, discoveryIds)
        .select(`${TableName.PkiDiscoveryConfig}.id`)
        .select(newestCompletedAt(tx).as("lastCompletedAt"))
        .select(
          completedRunsOfJob(tx)
            .where("targetsFailedCount", 0)
            .where(`${TableName.PkiDiscoveryScanHistory}.createdAt`, ">", oldestRunStartingManualWait())
            .max("completedAt")
            .as("lastFullScanAt")
        );
      return new Map(rows.map(({ id, lastCompletedAt, lastFullScanAt }) => [id, { lastCompletedAt, lastFullScanAt }]));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI discovery scan times" });
    }
  };

  const findDueForScan = async (tx?: Knex) => {
    try {
      const knex = tx || db.replicaNode();
      const docs = await knex(TableName.PkiDiscoveryConfig)
        .where({ isActive: true, isAutoScanEnabled: true })
        .whereNotNull("scanIntervalDays")
        .whereRaw(
          `COALESCE(((?) AT TIME ZONE 'UTC')::date + "scanIntervalDays" <= (NOW() AT TIME ZONE 'UTC')::date, true)`,
          [newestCompletedAt(knex)]
        );

      return docs as TPkiDiscoveryConfigs[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI discovery configs due for scan" });
    }
  };

  const findByIdWithInstallationCounts = async (id: string, tx?: Knex) => {
    try {
      const doc = await (tx || db.replicaNode())<TPkiDiscoveryConfigs>(TableName.PkiDiscoveryConfig)
        .where({ id })
        .first();

      if (!doc) return null;

      const installationCount = await (tx || db.replicaNode())(TableName.PkiDiscoveryInstallation)
        .where({ discoveryId: id })
        .count("id")
        .first();

      return {
        ...doc,
        linkedInstallationsCount: parseInt(String(installationCount?.count || "0"), 10)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI discovery config by ID with counts" });
    }
  };

  // The jobs whose scan makes claimScanSlot refuse another one in the project, unless it is an abandoned claim. `primary` is required because a replica
  // that is behind would miss a claim.
  const findInFlightScans = async (projectId: string, primary: Knex) => {
    try {
      const rows = await primary(TableName.PkiDiscoveryConfig)
        .where({ projectId })
        .whereIn("lastScanStatus", IN_FLIGHT_SCAN_STATUSES)
        .whereRaw(`${SCAN_QUEUED_AT} > ?`, [lostScanCutoff()])
        .select<(TScanState & { id: string })[]>("id", "lastScanStatus", "lastScanQueuedAt", "updatedAt");
      return rows;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI discovery scans in flight" });
    }
  };

  // Every scanned job of the project. Served by the (projectId, name) unique index, and one row per job however many runs.
  const findScanStates = async (projectId: string, primary: Knex) => {
    try {
      const rows = await primary(TableName.PkiDiscoveryConfig)
        .where({ projectId })
        .whereNotNull("lastScanStatus")
        .select<(TScanState & Pick<TPkiDiscoveryConfigs, "id" | "lastScanJobId">)[]>(
          "id",
          "lastScanStatus",
          "lastScanJobId",
          "lastScanQueuedAt",
          "updatedAt"
        );
      return rows;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI discovery scan states" });
    }
  };

  // Returns the lastScanQueuedAt it wrote, which tells this claim from any other of the job, or null when refused. Take it
  // from here, never from a database default: Postgres keeps microseconds that a Date drops, and the two would not match.
  //
  // An abandoned claim refuses nobody, neither its own job nor the others. That is checked again here, so once anything
  // has written to the job since (a second takeover, or a claim by the previous release) it refuses like any other.
  const claimScanSlot = async (
    discoveryId: string,
    projectId: string,
    { abandonedClaims = [], tx }: { abandonedClaims?: TAbandonedClaim[]; tx?: Knex } = {}
  ): Promise<Date | null> => {
    // The NOT EXISTS check on the other jobs can't see a claim another transaction hasn't committed, so claims in a
    // project take its lock first; the update below then starts after any earlier claim committed and sees it.
    const claim = async (trx: Knex) => {
      await trx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.PkiDiscoveryScanClaim(projectId)]);
      const cutoff = lostScanCutoff();
      const claimedAt = new Date();
      const isAbandoned = (qb: Knex.QueryBuilder) => {
        // Matches nothing by itself, so an empty list excuses no job.
        void qb.whereRaw("1 = 0");
        abandonedClaims.forEach((abandoned) => {
          void qb.orWhere((claimQb) => {
            void claimQb
              .where({
                id: abandoned.discoveryId,
                lastScanStatus: PkiDiscoveryScanStatus.Pending,
                lastScanQueuedAt: abandoned.claimedAt
              })
              .where("updatedAt", "<=", abandoned.unchangedSince);
          });
        });
      };
      const result = await trx(TableName.PkiDiscoveryConfig)
        .where({ id: discoveryId })
        .where((qb) => {
          void qb
            .whereNull("lastScanStatus")
            .orWhereNotIn("lastScanStatus", IN_FLIGHT_SCAN_STATUSES)
            .orWhereRaw(`${SCAN_QUEUED_AT} <= ?`, [cutoff])
            .orWhere(isAbandoned);
        })
        .whereNotExists(
          trx(TableName.PkiDiscoveryConfig)
            .select(trx.raw("1"))
            .where({ projectId })
            .whereIn("lastScanStatus", IN_FLIGHT_SCAN_STATUSES)
            .whereRaw(`${SCAN_QUEUED_AT} > ?`, [cutoff])
            .whereNot({ id: discoveryId })
            .whereNot(isAbandoned)
        )
        .update({ lastScanStatus: PkiDiscoveryScanStatus.Pending, lastScanQueuedAt: claimedAt })
        .returning("id");

      return result.length > 0 ? claimedAt : null;
    };

    try {
      return tx ? await claim(tx) : await db.transaction(claim);
    } catch (error) {
      throw new DatabaseError({ error, name: "Claim PKI discovery scan slot" });
    }
  };

  // Undoes a claim whose scan never reached the queue, so the job isn't left Pending with nothing to run it. The age goes
  // back with the status, or a lost scan would count as in flight again.
  const releaseScanClaim = async (discoveryId: string, claimedAt: Date, previous: TScanState, tx?: Knex) => {
    try {
      await (tx || db)(TableName.PkiDiscoveryConfig)
        .where({ id: discoveryId, lastScanStatus: PkiDiscoveryScanStatus.Pending, lastScanQueuedAt: claimedAt })
        .update({ lastScanStatus: previous.lastScanStatus ?? null, lastScanQueuedAt: scanQueuedAt(previous) });
    } catch (error) {
      throw new DatabaseError({ error, name: "Release PKI discovery scan claim" });
    }
  };

  // The only write of a scan's outcome to its job. Two runs of one job can overlap, so a run writes only while the job
  // names it in lastScanJobId, and not once the job is claimed again, when it still names the run before the claim. A run
  // that died before it started has no ID: it writes when no scan is in flight, or over its own claim. One that doesn't
  // know its claim, from an earlier release, writes over any claim, or its own would stay Pending. Returns whether it wrote.
  //
  // When it doesn't write, it still moves the job's updatedAt, which is how findScanStates' readers learn that a scan ended.
  const recordScanOutcome = async (
    discoveryId: string,
    run: TScanRunRef,
    outcome: Pick<TPkiDiscoveryConfigsUpdate, "lastScanStatus" | "lastScanMessage" | "lastScannedAt">,
    tx?: Knex
  ) => {
    try {
      const updatedCount = await (tx || db)(TableName.PkiDiscoveryConfig)
        .where({ id: discoveryId })
        .where((qb) => {
          if ("scanHistoryId" in run) {
            void qb
              .where({ lastScanJobId: run.scanHistoryId })
              .whereNot({ lastScanStatus: PkiDiscoveryScanStatus.Pending });
            return;
          }
          void qb
            .whereNull("lastScanStatus")
            .orWhereNotIn(
              "lastScanStatus",
              run.claimedAt === undefined ? [PkiDiscoveryScanStatus.Running] : IN_FLIGHT_SCAN_STATUSES
            )
            .orWhereRaw(`${SCAN_QUEUED_AT} <= ?`, [lostScanCutoff()]);
          if (run.claimedAt) {
            void qb.orWhere({ lastScanStatus: PkiDiscoveryScanStatus.Pending, lastScanQueuedAt: run.claimedAt });
          }
        })
        .update(outcome);
      if (updatedCount > 0) return true;
      await (tx || db)(TableName.PkiDiscoveryConfig)
        .where({ id: discoveryId })
        .update({ updatedAt: new Date() } as TPkiDiscoveryConfigsUpdate);
      return false;
    } catch (error) {
      throw new DatabaseError({ error, name: "Record PKI discovery scan outcome" });
    }
  };

  const findByName = async (projectId: string, name: string, tx?: Knex) => {
    try {
      const doc = await (tx || db.replicaNode())(TableName.PkiDiscoveryConfig).where({ projectId, name }).first();

      return doc;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI discovery config by name" });
    }
  };

  const findByGatewayId = async (gatewayId: string, tx?: Knex) => {
    const docs = await (tx || db.replicaNode())(TableName.PkiDiscoveryConfig)
      .leftJoin(TableName.Project, `${TableName.PkiDiscoveryConfig}.projectId`, `${TableName.Project}.id`)
      .where(`${TableName.PkiDiscoveryConfig}.gatewayId`, gatewayId)
      .select(
        db.ref("id").withSchema(TableName.PkiDiscoveryConfig),
        db.ref("name").withSchema(TableName.PkiDiscoveryConfig),
        db.ref("projectId").withSchema(TableName.PkiDiscoveryConfig),
        db.ref("name").withSchema(TableName.Project).as("projectName")
      );

    return docs;
  };

  const countByGatewayId = async (gatewayId: string, tx?: Knex) => {
    const result = await (tx || db.replicaNode())(TableName.PkiDiscoveryConfig)
      .where(`${TableName.PkiDiscoveryConfig}.gatewayId`, gatewayId)
      .count("id")
      .first();

    return parseInt(String(result?.count || "0"), 10);
  };

  const findByGatewayPoolId = async (gatewayPoolId: string, tx?: Knex) => {
    const docs = await (tx || db.replicaNode())(TableName.PkiDiscoveryConfig)
      .leftJoin(TableName.Project, `${TableName.PkiDiscoveryConfig}.projectId`, `${TableName.Project}.id`)
      .where(`${TableName.PkiDiscoveryConfig}.gatewayPoolId`, gatewayPoolId)
      .select(
        db.ref("id").withSchema(TableName.PkiDiscoveryConfig),
        db.ref("name").withSchema(TableName.PkiDiscoveryConfig),
        db.ref("projectId").withSchema(TableName.PkiDiscoveryConfig),
        db.ref("name").withSchema(TableName.Project).as("projectName")
      );

    return docs;
  };

  const countByGatewayPoolId = async (gatewayPoolId: string, tx?: Knex) => {
    const result = await (tx || db.replicaNode())(TableName.PkiDiscoveryConfig)
      .where(`${TableName.PkiDiscoveryConfig}.gatewayPoolId`, gatewayPoolId)
      .count("id")
      .first();

    return parseInt(String(result?.count || "0"), 10);
  };

  // FOR SHARE, so an edit or delete of the job waits until the caller's transaction ends.
  const findByIdForShare = async (id: string, tx: Knex) => {
    try {
      return (await tx(TableName.PkiDiscoveryConfig).where({ id }).forShare().first()) as
        | TPkiDiscoveryConfigs
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI discovery config by ID for share" });
    }
  };

  const findByIdForUpdate = async (id: string, tx: Knex) => {
    try {
      return (await tx(TableName.PkiDiscoveryConfig).where({ id }).forUpdate().first()) as
        | TPkiDiscoveryConfigs
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI discovery config by ID for update" });
    }
  };

  return {
    ...pkiDiscoveryConfigOrm,
    primaryNode: () => db.primaryNode(),
    findByIdForShare,
    findByIdForUpdate,
    findByProjectId,
    countByProjectId,
    findDueForScan,
    findByIdWithInstallationCounts,
    findByName,
    findInFlightScans,
    findScanStates,
    findScanTimes,
    claimScanSlot,
    releaseScanClaim,
    recordScanOutcome,
    findByGatewayId,
    countByGatewayId,
    findByGatewayPoolId,
    countByGatewayPoolId
  };
};
