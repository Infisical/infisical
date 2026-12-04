import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { ormify, selectAllTableCols } from "@app/lib/knex";

import {
  PAM_RECORDING_BACKEND_DETAILS,
  TPamExternalRecordingBackend
} from "../pam-session-recording/pam-recording-backends";
import { PamRecordingStorageBackend } from "../pam-session-recording/pam-recording-enums";
import { PamAccessMethod, PamSessionStatus } from "../pam/pam-enums";
import { pamProjectIdsInOrgTree } from "../pam/pam-resource-limit-fns";

export type TPamSessionDALFactory = ReturnType<typeof pamSessionDALFactory>;

export const pamSessionDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.PamSession);

  const findById = async (id: string, tx?: Knex) => {
    const session = await (tx || db.replicaNode())(TableName.PamSession)
      .leftJoin(TableName.GatewayV2, `${TableName.GatewayV2}.id`, `${TableName.PamSession}.gatewayId`)
      .select(selectAllTableCols(TableName.PamSession))
      .select(db.ref("name").withSchema(TableName.GatewayV2).as("gatewayName"))
      .select(db.ref("identityId").withSchema(TableName.GatewayV2).as("gatewayIdentityId"))
      .where(`${TableName.PamSession}.id`, id)
      .first();

    return session;
  };

  // Returns whichever key ends up stored, so a caller that loses the claim still gets the
  // winner's. One statement on the primary, because a follow-up read could hit a lagging replica.
  const claimRecordingSecrets = async (
    sessionId: string,
    encryptedSessionKey: Buffer,
    gatewayUploadTokenHash: Buffer,
    tx?: Knex
  ) => {
    const [row] = await (tx || db)(TableName.PamSession)
      .where({ id: sessionId })
      .update({
        encryptedSessionKey: db.raw("COALESCE(??, ?)", [
          "encryptedSessionKey",
          encryptedSessionKey
        ]) as unknown as Buffer,
        gatewayUploadTokenHash: db.raw("CASE WHEN ?? IS NULL THEN ? ELSE ?? END", [
          "encryptedSessionKey",
          gatewayUploadTokenHash,
          "gatewayUploadTokenHash"
        ]) as unknown as Buffer
      })
      .returning(["encryptedSessionKey"]);

    return row as { encryptedSessionKey: Buffer | null } | undefined;
  };

  const countActiveWebSessions = async (userId: string, projectId: string, tx?: Knex): Promise<number> => {
    const result = await (tx || db.replicaNode())(TableName.PamSession)
      .where("userId", userId)
      .where("projectId", projectId)
      .where("accessMethod", PamAccessMethod.Web)
      .whereIn("status", [PamSessionStatus.Starting, PamSessionStatus.Active])
      .count("id as count")
      .first();

    return Number((result as { count?: string | number })?.count ?? 0);
  };

  const endExpiredWebSessions = async (userId: string, projectId: string, tx?: Knex): Promise<number> => {
    const now = new Date();
    const updatedCount = await (tx || db)(TableName.PamSession)
      .where("userId", userId)
      .where("projectId", projectId)
      .where("accessMethod", PamAccessMethod.Web)
      .whereIn("status", [PamSessionStatus.Active, PamSessionStatus.Starting])
      .where("expiresAt", "<", now)
      .update({ status: PamSessionStatus.Ended, endedAt: now });
    return updatedCount;
  };

  const endSessionById = async (sessionId: string, tx?: Knex) => {
    const [updated] = await (tx || db)(TableName.PamSession)
      .where("id", sessionId)
      .whereIn("status", [PamSessionStatus.Active, PamSessionStatus.Starting])
      .update({ status: PamSessionStatus.Ended, endedAt: new Date() })
      .returning("*");
    return updated;
  };

  const isSessionTerminated = async (sessionId: string, { fromPrimary = false }: { fromPrimary?: boolean } = {}) => {
    const session = await (fromPrimary ? db.primaryNode() : db.replicaNode())(TableName.PamSession)
      .where("id", sessionId)
      .select("status")
      .first();
    return session?.status === PamSessionStatus.Terminated;
  };

  const terminateSessionById = async (sessionId: string, tx?: Knex) => {
    const [updated] = await (tx || db)(TableName.PamSession)
      .where("id", sessionId)
      .whereIn("status", [PamSessionStatus.Active, PamSessionStatus.Starting])
      .update({ status: PamSessionStatus.Terminated, endedAt: new Date() })
      .returning("*");
    return updated;
  };

  const activateSession = async (sessionId: string, tx?: Knex) => {
    const [updated] = await (tx || db)(TableName.PamSession)
      .where("id", sessionId)
      .where("status", PamSessionStatus.Starting)
      .update({ status: PamSessionStatus.Active, startedAt: new Date() })
      .returning("*");
    return updated;
  };

  const findByProjectId = async (projectId: string, tx?: Knex) => {
    const sessions = await (tx || db.replicaNode())(TableName.PamSession)
      .leftJoin(TableName.GatewayV2, `${TableName.GatewayV2}.id`, `${TableName.PamSession}.gatewayId`)
      .select(selectAllTableCols(TableName.PamSession))
      .select(db.ref("name").withSchema(TableName.GatewayV2).as("gatewayName"))
      .select(db.ref("identityId").withSchema(TableName.GatewayV2).as("gatewayIdentityId"))
      .where(`${TableName.PamSession}.projectId`, projectId);

    return sessions;
  };

  const findAccessibleByProjectId = async (
    projectId: string,
    {
      viewSessionsFolderIds,
      viewSessionsAccountIds,
      includeOrphaned = false,
      offset,
      limit,
      search,
      status
    }: {
      viewSessionsFolderIds: string[];
      viewSessionsAccountIds: string[];
      includeOrphaned?: boolean;
      offset?: number;
      limit?: number;
      search?: string;
      status?: string;
    },
    tx?: Knex
  ) => {
    // Visibility comes solely from ViewSessions scopes; no scopes means no sessions, and skipping
    // this guard would leave the filter block empty and match every session in the project.
    if (viewSessionsFolderIds.length === 0 && viewSessionsAccountIds.length === 0 && !includeOrphaned) {
      return { sessions: [], totalCount: 0 };
    }

    const baseQuery = (tx || db.replicaNode())(TableName.PamSession)
      .leftJoin(TableName.PamAccount, `${TableName.PamAccount}.id`, `${TableName.PamSession}.accountId`)
      .where(`${TableName.PamSession}.projectId`, projectId)
      .where((top) => {
        if (viewSessionsFolderIds.length > 0) {
          void top.orWhereIn(`${TableName.PamAccount}.folderId`, viewSessionsFolderIds);
        }
        if (viewSessionsAccountIds.length > 0) {
          void top.orWhereIn(`${TableName.PamSession}.accountId`, viewSessionsAccountIds);
        }
        if (includeOrphaned) {
          void top.orWhereNull(`${TableName.PamSession}.accountId`);
        }
      });

    if (search) {
      const term = `%${sanitizeSqlLikeString(search)}%`;
      void baseQuery.where((qb) => {
        void qb
          .orWhereILike(`${TableName.PamSession}.accountName`, term)
          .orWhereILike(`${TableName.PamSession}.actorName`, term)
          .orWhereILike(`${TableName.PamSession}.actorEmail`, term)
          .orWhereILike(`${TableName.PamSession}.folderName`, term);
      });
    }

    if (status) {
      void baseQuery.where(`${TableName.PamSession}.status`, status);
    }

    const countQuery = baseQuery
      .clone()
      .clearSelect()
      .count(`${TableName.PamSession}.id as count`)
      .first<{ count: string }>();

    const dataQuery = baseQuery
      .clone()
      .leftJoin(TableName.GatewayV2, `${TableName.GatewayV2}.id`, `${TableName.PamSession}.gatewayId`)
      .select(selectAllTableCols(TableName.PamSession))
      .select(db.ref("folderId").withSchema(TableName.PamAccount).as("folderId"))
      .select(db.ref("name").withSchema(TableName.GatewayV2).as("gatewayName"))
      .select(db.ref("identityId").withSchema(TableName.GatewayV2).as("gatewayIdentityId"))
      .orderBy(`${TableName.PamSession}.createdAt`, "desc");

    if (limit) void dataQuery.limit(limit);
    if (offset) void dataQuery.offset(offset);

    const [countResult, sessions] = await Promise.all([countQuery, dataQuery]);

    return { sessions, totalCount: Number(countResult?.count ?? 0) };
  };

  const findLiveByOrgAndUserIds = async (orgIds: string[], userIds: string[], tx?: Knex) => {
    if (!orgIds.length || !userIds.length) return [];

    return (tx || db)(TableName.PamSession)
      .join(TableName.Project, `${TableName.Project}.id`, `${TableName.PamSession}.projectId`)
      .select(selectAllTableCols(TableName.PamSession))
      .whereIn(`${TableName.Project}.orgId`, orgIds)
      .whereIn(`${TableName.PamSession}.userId`, userIds)
      .whereIn(`${TableName.PamSession}.status`, [PamSessionStatus.Active, PamSessionStatus.Starting]);
  };

  // Mirrors recordsToPostgres: uploads fall back to Postgres when an external backend lacks a connection or location.
  const countLivePostgresRecordingInOrgTree = async (rootOrgId: string, tx?: Knex): Promise<number> => {
    const conn = tx || db;
    const session = TableName.PamSession;
    const account = TableName.PamAccount;
    const template = TableName.PamAccountTemplate;
    const result = await conn(session)
      .leftJoin(account, `${account}.id`, `${session}.accountId`)
      .leftJoin(template, `${template}.id`, `${account}.templateId`)
      .whereIn(`${session}.projectId`, pamProjectIdsInOrgTree(conn, rootOrgId))
      .whereIn(`${session}.status`, [PamSessionStatus.Starting, PamSessionStatus.Active])
      .where(`${session}.expiresAt`, ">", new Date())
      .whereNotNull(`${session}.gatewayId`)
      .where((qb) => {
        void qb
          .whereNull(`${template}.id`)
          .orWhereRaw(`coalesce(??->>'recordingStorageBackend', ?) = ?`, [
            `${template}.settings`,
            PamRecordingStorageBackend.Postgres,
            PamRecordingStorageBackend.Postgres
          ])
          .orWhereRaw(`coalesce(??, ??) is null`, [
            `${account}.recordingConnectionId`,
            `${template}.recordingConnectionId`
          ]);
        (Object.keys(PAM_RECORDING_BACKEND_DETAILS) as TPamExternalRecordingBackend[]).forEach((backend) => {
          const key = PAM_RECORDING_BACKEND_DETAILS[backend].settingsKey;
          void qb.orWhereRaw(`??->>'recordingStorageBackend' = ? and coalesce(??->?, ??->?) is null`, [
            `${template}.settings`,
            backend,
            `${account}.settingsOverrides`,
            key,
            `${template}.settings`,
            key
          ]);
        });
      })
      .count(`${session}.id as count`)
      .first();

    return Number((result as { count?: string | number })?.count ?? 0);
  };

  const countLiveCliSessionsForActor = async (
    actor: { userId?: string; identityId?: string },
    rootOrgId: string,
    tx?: Knex
  ): Promise<number> => {
    const conn = tx || db;
    const result = await conn(TableName.PamSession)
      .where(actor.identityId ? { identityId: actor.identityId } : { userId: actor.userId })
      .where({ accessMethod: PamAccessMethod.Cli })
      .whereIn("projectId", pamProjectIdsInOrgTree(conn, rootOrgId))
      .whereIn("status", [PamSessionStatus.Starting, PamSessionStatus.Active])
      .where("expiresAt", ">", new Date())
      .count("id as count")
      .first();

    return Number((result as { count?: string | number })?.count ?? 0);
  };

  return {
    ...orm,
    findById,
    countLiveCliSessionsForActor,
    findLiveByOrgAndUserIds,
    countLivePostgresRecordingInOrgTree,
    claimRecordingSecrets,
    countActiveWebSessions,
    endExpiredWebSessions,
    endSessionById,
    isSessionTerminated,
    terminateSessionById,
    activateSession,
    findByProjectId,
    findAccessibleByProjectId
  };
};
