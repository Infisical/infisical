import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { toIdSet } from "@app/lib/fn";

import { PkiSync } from "./pki-sync-enums";

export type TAlertPkiSync = {
  id: string;
  name: string;
  destination: PkiSync;
  applicationId: string | null;
  applicationName: string | null;
};

type TFindSyncsByIdsInput = {
  projectId: string;
  syncIds: string[];
  applicationId?: string;
  applicationIds?: string[];
  filterSyncIds?: string[];
};

export type TCertManagerPkiSyncAlertDALFactory = ReturnType<typeof certManagerPkiSyncAlertDALFactory>;

export const certManagerPkiSyncAlertDALFactory = (db: TDbClient) => {
  const findSyncsByIds = async ({
    projectId,
    syncIds,
    applicationId,
    applicationIds,
    filterSyncIds
  }: TFindSyncsByIdsInput): Promise<TAlertPkiSync[]> => {
    const allowedSyncIds = filterSyncIds?.length ? toIdSet(filterSyncIds) : null;
    const effectiveIds = allowedSyncIds ? syncIds.filter((id) => allowedSyncIds.has(id.toLowerCase())) : syncIds;
    if (effectiveIds.length === 0) return [];

    try {
      const query = db
        .primaryNode()(TableName.PkiSync)
        .leftJoin(TableName.PkiApplication, `${TableName.PkiApplication}.id`, `${TableName.PkiSync}.applicationId`)
        .where(`${TableName.PkiSync}.projectId`, projectId)
        .whereIn(`${TableName.PkiSync}.id`, effectiveIds)
        .select<TAlertPkiSync[]>(
          `${TableName.PkiSync}.id`,
          `${TableName.PkiSync}.name`,
          `${TableName.PkiSync}.destination`,
          `${TableName.PkiSync}.applicationId`,
          db.ref("name").withSchema(TableName.PkiApplication).as("applicationName")
        );

      if (applicationId) {
        void query.where(`${TableName.PkiSync}.applicationId`, applicationId);
      } else if (applicationIds?.length) {
        void query.whereIn(`${TableName.PkiSync}.applicationId`, applicationIds);
      }

      return await query;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindAlertPkiSyncsByIds" });
    }
  };

  const findProjectSyncIds = async (
    projectId: string,
    syncIds: string[],
    applicationId?: string
  ): Promise<string[]> => {
    if (syncIds.length === 0) return [];
    try {
      const query = db
        .primaryNode()(TableName.PkiSync)
        .where({ projectId, ...(applicationId ? { applicationId } : {}) })
        .whereRaw(`"${TableName.PkiSync}"."id" = ANY(?::uuid[])`, [syncIds]);
      const rows = await query.select<{ id: string }[]>("id");
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectPkiSyncIds" });
    }
  };

  const findSyncNamesByIds = async (projectId: string, syncIds: string[]): Promise<{ id: string; name: string }[]> => {
    if (syncIds.length === 0) return [];
    try {
      return await db
        .primaryNode()(TableName.PkiSync)
        .where({ projectId })
        .whereRaw(`"${TableName.PkiSync}"."id" = ANY(?::uuid[])`, [syncIds])
        .select<{ id: string; name: string }[]>("id", "name");
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPkiSyncNamesByIds" });
    }
  };

  return { findSyncsByIds, findProjectSyncIds, findSyncNamesByIds };
};
