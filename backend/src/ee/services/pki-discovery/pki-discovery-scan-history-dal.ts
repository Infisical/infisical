import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TPkiDiscoveryScanHistory } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

import type { TPkiDiscoveryScannedTarget } from "./pki-discovery-scan-run-fns";

export type TPkiDiscoveryScanHistoryDALFactory = ReturnType<typeof pkiDiscoveryScanHistoryDALFactory>;

// finishScanRun is the only writer of scannedTargets.
type TScanHistoryRow = Omit<TPkiDiscoveryScanHistory, "scannedTargets"> & {
  scannedTargets?: TPkiDiscoveryScannedTarget[] | null;
  hasNewerRun: boolean;
};

export const pkiDiscoveryScanHistoryDALFactory = (db: TDbClient) => {
  const pkiDiscoveryScanHistoryOrm = ormify(db, TableName.PkiDiscoveryScanHistory);

  // Asked of the database rather than the rows returned, because the newer run can be on another page. By createdAt, which
  // is the database's clock, not each worker's, and is indexed with discoveryConfigId.
  const selectRuns = (knex: Knex) =>
    knex(TableName.PkiDiscoveryScanHistory)
      .select(`${TableName.PkiDiscoveryScanHistory}.*`)
      .select(
        knex.raw(`EXISTS ? as "hasNewerRun"`, [
          knex(`${TableName.PkiDiscoveryScanHistory} as newer`)
            .select(knex.raw("1"))
            .where("newer.discoveryConfigId", knex.ref(`${TableName.PkiDiscoveryScanHistory}.discoveryConfigId`))
            .where("newer.createdAt", ">", knex.ref(`${TableName.PkiDiscoveryScanHistory}.createdAt`))
        ])
      );

  const findLatestByDiscoveryId = async (discoveryConfigId: string, tx?: Knex) => {
    try {
      const doc = await selectRuns(tx || db.replicaNode())
        .where({ discoveryConfigId })
        .orderBy("startedAt", "desc")
        .first();

      return doc as TScanHistoryRow | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find latest PKI discovery scan history by discovery ID" });
    }
  };

  const findByDiscoveryId = async (
    discoveryConfigId: string,
    { offset = 0, limit = 25, tx }: { offset?: number; limit?: number; tx?: Knex } = {}
  ) => {
    try {
      const docs = await selectRuns(tx || db.replicaNode())
        .where({ discoveryConfigId })
        .orderBy("startedAt", "desc")
        .offset(offset)
        .limit(limit);

      return docs as TScanHistoryRow[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI discovery scan history by discovery ID" });
    }
  };

  const countByDiscoveryId = async (discoveryConfigId: string, tx?: Knex) => {
    try {
      const result = await (tx || db.replicaNode())(TableName.PkiDiscoveryScanHistory)
        .where({ discoveryConfigId })
        .count("id")
        .first();

      return parseInt(String(result?.count || "0"), 10);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count PKI discovery scan history by discovery ID" });
    }
  };

  return {
    ...pkiDiscoveryScanHistoryOrm,
    findLatestByDiscoveryId,
    findByDiscoveryId,
    countByDiscoveryId
  };
};
