import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { AccessScope, TableName, TProjectKeys } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify, selectAllTableCols } from "@app/lib/knex";

export type TProjectKeyDALFactory = ReturnType<typeof projectKeyDALFactory>;

export const projectKeyDALFactory = (db: TDbClient) => {
  const projectKeyOrm = ormify(db, TableName.ProjectKeys);

  const findLatestProjectKey = async (
    userId: string,
    projectId: string,
    tx?: Knex
  ): Promise<(TProjectKeys & { sender: { publicKey?: string } }) | undefined> => {
    try {
      const projectKey = await (tx || db.replicaNode())(TableName.ProjectKeys)
        .join(TableName.Users, `${TableName.ProjectKeys}.senderId`, `${TableName.Users}.id`)
        .leftJoin(TableName.UserEncryptionKey, `${TableName.UserEncryptionKey}.userId`, `${TableName.Users}.id`)
        .where({ projectId, receiverId: userId })
        .orderBy("createdAt", "desc", "last")
        .select(selectAllTableCols(TableName.ProjectKeys))
        .select(db.ref("publicKey").withSchema(TableName.UserEncryptionKey))
        .first();
      if (projectKey) {
        return { ...projectKey, sender: { publicKey: projectKey.publicKey || undefined } };
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Find latest project key" });
    }
  };

  const findAllProjectUserPubKeys = async (projectId: string, tx?: Knex) => {
    try {
      const pubKeys = await (tx || db.replicaNode())(TableName.Membership)
        .where(`${TableName.Membership}.scopeProjectId` as "scopeProjectId", projectId)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
        .leftJoin(TableName.UserEncryptionKey, `${TableName.Users}.id`, `${TableName.UserEncryptionKey}.userId`)
        .select(db.ref("userId").withSchema(TableName.Users), "publicKey");
      return pubKeys;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find all workspace pub keys" });
    }
  };

  // Every project of the orgs, pending deletion included, selected in the query: ormify's $in would bind each id of a
  // large org's projects and pass Postgres's 65,535 bind limit.
  const deleteForReceiversInOrgs = async (
    { receiverIds, orgIds }: { receiverIds: string[]; orgIds: string[] },
    tx?: Knex
  ) => {
    if (!receiverIds.length || !orgIds.length) return;
    try {
      const conn = tx || db;
      await conn(TableName.ProjectKeys)
        .whereIn("receiverId", receiverIds)
        .whereIn("projectId", conn(TableName.Project).whereRaw(`?? = ANY(?::uuid[])`, ["orgId", orgIds]).select("id"))
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete project keys for receivers in orgs" });
    }
  };

  return {
    ...projectKeyOrm,
    deleteForReceiversInOrgs,
    findAllProjectUserPubKeys,
    findLatestProjectKey
  };
};
