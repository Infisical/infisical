import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { HoneyTokensSchema, TableName, THoneyTokens } from "@app/db/schemas";
import { ormify, selectAllTableCols } from "@app/lib/knex";

import { HoneyTokenStatus, HoneyTokenType } from "./honey-token-enums";
import { getHoneyTokenConfig } from "./honey-token-types";

const POLLED_HONEY_TOKEN_COLUMNS = Object.keys(HoneyTokensSchema.shape).filter(
  (column) => column !== "encryptedCredentials"
);

export type THoneyTokenDALFactory = ReturnType<typeof honeyTokenDALFactory>;

export const honeyTokenDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.HoneyToken);

  const findByFolderIds = async (folderIds: string[], tx?: Knex) => {
    const rows = await (tx || db.replicaNode())(TableName.HoneyToken)
      .whereIn(`${TableName.HoneyToken}.folderId`, folderIds)
      .join(TableName.SecretFolder, `${TableName.SecretFolder}.id`, `${TableName.HoneyToken}.folderId`)
      .join(TableName.Environment, `${TableName.Environment}.id`, `${TableName.SecretFolder}.envId`)
      .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
      .whereNull(`${TableName.Environment}.deleteAfter`)
      .whereNull(`${TableName.Project}.deleteAfter`)
      .select(
        db.ref("id").withSchema(TableName.HoneyToken),
        db.ref("name").withSchema(TableName.HoneyToken),
        db.ref("description").withSchema(TableName.HoneyToken),
        db.ref("type").withSchema(TableName.HoneyToken),
        db.ref("config").withSchema(TableName.HoneyToken),
        db.ref("status").withSchema(TableName.HoneyToken),
        db.ref("lastCheckError").withSchema(TableName.HoneyToken),
        db.ref("secretsMapping").withSchema(TableName.HoneyToken),
        db.ref("createdAt").withSchema(TableName.HoneyToken),
        db.ref("updatedAt").withSchema(TableName.HoneyToken)
      )
      .select(
        // the joined rows always exist here, unlike the nullable honey token columns
        db.ref("projectId").withSchema(TableName.Environment).as("projectId"),
        db.ref("id").withSchema(TableName.SecretFolder).as("folderId"),
        db.ref("id").withSchema(TableName.Environment).as("envId"),
        db.ref("name").withSchema(TableName.Environment).as("envName"),
        db.ref("slug").withSchema(TableName.Environment).as("envSlug"),
        db.ref("name").withSchema(TableName.SecretFolder).as("folderName")
      );

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      type: row.type,
      config: getHoneyTokenConfig(row),
      status: row.status,
      lastCheckError: row.lastCheckError,
      projectId: row.projectId,
      folderId: row.folderId,
      secretsMapping: row.secretsMapping as Record<string, string>,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      environment: {
        id: row.envId,
        name: row.envName,
        slug: row.envSlug
      },
      folder: {
        path: row.folderName
      }
    }));
  };

  const countByFolderIds = async (folderIds: string[], search?: string, tx?: Knex) => {
    const query = (tx || db.replicaNode())(TableName.HoneyToken)
      .whereIn(`${TableName.HoneyToken}.folderId`, folderIds)
      .join(TableName.SecretFolder, `${TableName.SecretFolder}.id`, `${TableName.HoneyToken}.folderId`)
      .join(TableName.Environment, `${TableName.Environment}.id`, `${TableName.SecretFolder}.envId`)
      .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
      .whereNull(`${TableName.Environment}.deleteAfter`)
      .whereNull(`${TableName.Project}.deleteAfter`);

    if (search) {
      void query.where(`${TableName.HoneyToken}.name`, "ilike", `%${search}%`);
    }

    const [result] = await query.countDistinct<{ count: string | number }>({
      count: `${TableName.HoneyToken}.name`
    });
    return Number(result?.count ?? 0);
  };

  // A null folderId means the folder was deleted and the cleanup queue has not reaped the row yet, so it is
  // treated as gone.
  const findLiveById = async (id: string, tx?: Knex) => {
    const row = await (tx || db.replicaNode())(TableName.HoneyToken)
      .where(`${TableName.HoneyToken}.id`, id)
      .whereNotNull(`${TableName.HoneyToken}.folderId`)
      .first();

    return row?.folderId ? { ...row, folderId: row.folderId } : null;
  };

  const findOneByTokenIdentifier = async (type: HoneyTokenType, tokenIdentifier: string, tx?: Knex) => {
    const row = await (tx || db.replicaNode())(TableName.HoneyToken)
      .join(TableName.Project, `${TableName.HoneyToken}.projectId`, `${TableName.Project}.id`)
      .where(`${TableName.HoneyToken}.type`, type)
      .where(`${TableName.HoneyToken}.tokenIdentifier`, tokenIdentifier)
      .whereNotNull(`${TableName.HoneyToken}.folderId`)
      .select(selectAllTableCols(TableName.HoneyToken), db.ref("orgId").withSchema(TableName.Project).as("orgId"))
      .first();

    return row ?? null;
  };

  const countByOrgId = async (orgId: string, tx?: Knex) => {
    const [result] = await (tx || db.replicaNode())(TableName.HoneyToken)
      .join(TableName.Project, `${TableName.HoneyToken}.projectId`, `${TableName.Project}.id`)
      .where(`${TableName.Project}.orgId`, orgId)
      .whereNull(`${TableName.Project}.deleteAfter`)
      .whereNot(`${TableName.HoneyToken}.status`, "revoked")
      .whereNotNull(`${TableName.HoneyToken}.folderId`)
      .count<{ count: string | number }>({
        count: `${TableName.HoneyToken}.id`
      });

    return Number(result?.count ?? 0);
  };

  const tryMarkTriggered = async (honeyTokenId: string, cooldownMs: number, tx?: Knex) => {
    const now = new Date();
    const cooldownThreshold = new Date(now.getTime() - cooldownMs);

    const [row] = await (tx || db)(TableName.HoneyToken)
      .where({ id: honeyTokenId })
      .whereNotIn("status", [HoneyTokenStatus.Revoked, HoneyTokenStatus.Unavailable])
      .andWhere((qb) => {
        void qb.whereNull("lastTriggeredAt").orWhere("lastTriggeredAt", "<=", cooldownThreshold);
      })
      .update({
        status: "triggered",
        lastTriggeredAt: now
      })
      .returning("*");

    return row ?? null;
  };

  const createSecretMappings = async (honeyTokenId: string, secretIds: string[], tx?: Knex) => {
    if (!secretIds.length) return;

    await (tx || db)(TableName.HoneyTokenSecretMapping)
      .insert(
        secretIds.map((secretId) => ({
          honeyTokenId,
          secretId
        }))
      )
      .onConflict("secretId")
      .merge({ honeyTokenId });
  };

  const deleteSecretMappingsByHoneyTokenId = async (honeyTokenId: string, tx?: Knex) => {
    await (tx || db)(TableName.HoneyTokenSecretMapping).where({ honeyTokenId }).delete();
  };

  const countByProjectId = async (projectId: string, tx?: Knex) => {
    const [result] = await (tx || db.replicaNode())(TableName.HoneyToken)
      .join(TableName.SecretFolder, `${TableName.SecretFolder}.id`, `${TableName.HoneyToken}.folderId`)
      .join(TableName.Environment, `${TableName.Environment}.id`, `${TableName.SecretFolder}.envId`)
      .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
      .where(`${TableName.HoneyToken}.projectId`, projectId)
      .whereNot(`${TableName.HoneyToken}.status`, "revoked")
      // exclude honey tokens in soft-deleted environments / projects, mirroring findByFolderIds and the other counts
      .whereNull(`${TableName.Environment}.deleteAfter`)
      .whereNull(`${TableName.Project}.deleteAfter`)
      .count<{ count: string | number }>({
        count: `${TableName.HoneyToken}.id`
      });

    return Number(result?.count ?? 0);
  };

  const $selectForCleanup = (knex: Knex) =>
    knex(TableName.HoneyToken)
      .join(TableName.Project, `${TableName.HoneyToken}.projectId`, `${TableName.Project}.id`)
      .select(
        db.ref("id").withSchema(TableName.HoneyToken),
        db.ref("type").withSchema(TableName.HoneyToken),
        db.ref("status").withSchema(TableName.HoneyToken),
        db.ref("config").withSchema(TableName.HoneyToken),
        db.ref("projectId").withSchema(TableName.HoneyToken),
        db.ref("encryptedCredentials").withSchema(TableName.HoneyToken),
        db.ref("orgId").withSchema(TableName.Project)
      );

  // Read before a project or org is deleted, so it uses the primary: a token a lagging replica has not seen yet
  // would be deleted without being revoked, with nothing left for a later pass to recover.
  const findUnrevokedByProjectIdForCleanup = async (projectId: string, tx?: Knex) =>
    $selectForCleanup(tx || db)
      .where(`${TableName.HoneyToken}.projectId`, projectId)
      .whereNot(`${TableName.HoneyToken}.status`, HoneyTokenStatus.Revoked);

  // covers sub-orgs at any depth, since deleting an org cascades through parentOrgId
  const findUnrevokedByOrgTreeForCleanup = async (orgId: string, tx?: Knex) =>
    $selectForCleanup(tx || db)
      .whereIn(
        `${TableName.Project}.orgId`,
        (tx || db)
          .withRecursive("org_tree", (qb) => {
            void qb
              .select("id")
              .from(TableName.Organization)
              .where("id", orgId)
              .union((uqb) => {
                void uqb
                  .select(`${TableName.Organization}.id`)
                  .from(TableName.Organization)
                  .join("org_tree", `${TableName.Organization}.parentOrgId`, "org_tree.id");
              });
          })
          .select("id")
          .from("org_tree")
      )
      .whereNot(`${TableName.HoneyToken}.status`, HoneyTokenStatus.Revoked);

  const findByIdForCleanup = async (id: string, tx?: Knex) =>
    $selectForCleanup(tx || db)
      .where(`${TableName.HoneyToken}.id`, id)
      .first();

  const findFolderlessForCleanup = async (limit: number, tx?: Knex) =>
    $selectForCleanup(tx || db)
      .whereNull(`${TableName.HoneyToken}.folderId`)
      .orderBy(`${TableName.HoneyToken}.updatedAt`, "asc")
      .limit(limit);

  // The OpenAI tokens one poll checks: still tracked, in a live project, and not already known to be gone.
  const findPollableOpenAITokens = async (
    { orgId, connectionId, openaiProjectId }: { orgId: string; connectionId: string; openaiProjectId: string },
    tx?: Knex
  ) =>
    (tx || db.replicaNode())(TableName.HoneyToken)
      .join(TableName.Project, `${TableName.HoneyToken}.projectId`, `${TableName.Project}.id`)
      .where(`${TableName.Project}.orgId`, orgId)
      .whereNull(`${TableName.Project}.deleteAfter`)
      .where(`${TableName.HoneyToken}.type`, HoneyTokenType.OpenAI)
      .whereRaw(`"${TableName.HoneyToken}"."config"->>'connectionId' = ?`, [connectionId])
      .whereRaw(`"${TableName.HoneyToken}"."config"->>'openaiProjectId' = ?`, [openaiProjectId])
      .whereNotNull(`${TableName.HoneyToken}.folderId`)
      .whereNotNull(`${TableName.HoneyToken}.tokenIdentifier`)
      .where(`${TableName.HoneyToken}.status`, HoneyTokenStatus.Active)
      .select<(Omit<THoneyTokens, "encryptedCredentials"> & { orgId: string })[]>(
        // The decoy credentials stay out of the poll, which never needs them.
        ...POLLED_HONEY_TOKEN_COLUMNS.map((column) => `${TableName.HoneyToken}.${column}`),
        db.ref("orgId").withSchema(TableName.Project).as("orgId")
      );

  // OpenAI tokens are polled per connection and project, which each token records in its config.
  const findPollableOpenAIProjects = async (tx?: Knex) =>
    (tx || db.replicaNode())(TableName.HoneyToken)
      .join(TableName.Project, `${TableName.HoneyToken}.projectId`, `${TableName.Project}.id`)
      .whereNull(`${TableName.Project}.deleteAfter`)
      .where(`${TableName.HoneyToken}.type`, HoneyTokenType.OpenAI)
      .whereNotNull(`${TableName.HoneyToken}.folderId`)
      .where(`${TableName.HoneyToken}.status`, HoneyTokenStatus.Active)
      .distinct<{ orgId: string; connectionId: string | null; openaiProjectId: string | null }[]>(
        db.ref("orgId").withSchema(TableName.Project),
        db.raw(`"${TableName.HoneyToken}"."config"->>'connectionId' as "connectionId"`),
        db.raw(`"${TableName.HoneyToken}"."config"->>'openaiProjectId' as "openaiProjectId"`)
      );

  // The OpenAI projects an org's honey tokens use through a connection. Revoked tokens count, since their rows stay;
  // these are the only existing projects a new token may go in, because Infisical created each of them for a token.
  const $openAIProjectsInUse = (knex: Knex, { orgId, connectionId }: { orgId: string; connectionId: string }) =>
    knex(TableName.HoneyToken)
      .join(TableName.Project, `${TableName.HoneyToken}.projectId`, `${TableName.Project}.id`)
      .where(`${TableName.Project}.orgId`, orgId)
      .where(`${TableName.HoneyToken}.type`, HoneyTokenType.OpenAI)
      .whereRaw(`"${TableName.HoneyToken}"."config"->>'connectionId' = ?`, [connectionId]);

  // Reads the primary, so a project a token was just created in is listed right away.
  const findOpenAIProjectIdsInUse = async (input: { orgId: string; connectionId: string }, tx?: Knex) => {
    const rows = await $openAIProjectsInUse(tx || db, input).distinct<{ openaiProjectId: string }[]>(
      db.raw(`"${TableName.HoneyToken}"."config"->>'openaiProjectId' as "openaiProjectId"`)
    );
    return rows.map((row) => row.openaiProjectId);
  };

  // Reads the primary: a project another token was just created in must already count.
  const isOpenAIProjectInUse = async (
    { orgId, connectionId, openaiProjectId }: { orgId: string; connectionId: string; openaiProjectId: string },
    tx?: Knex
  ) =>
    Boolean(
      await $openAIProjectsInUse(tx || db, { orgId, connectionId })
        .whereRaw(`"${TableName.HoneyToken}"."config"->>'openaiProjectId' = ?`, [openaiProjectId])
        .first(`${TableName.HoneyToken}.id`)
    );

  // Skips rows that already hold the value, so a healthy poll writes nothing.
  const setLastCheckError = async (honeyTokenIds: string[], lastCheckError: string | null, tx?: Knex) => {
    if (!honeyTokenIds.length) return;
    const value = lastCheckError?.slice(0, 512) ?? null;
    await (tx || db)(TableName.HoneyToken)
      .whereIn("id", honeyTokenIds)
      .whereRaw(`"lastCheckError" IS DISTINCT FROM ?`, [value])
      .update({ lastCheckError: value });
  };

  const markUnavailable = async (honeyTokenIds: string[], reason: string, tx?: Knex) => {
    if (!honeyTokenIds.length) return [];
    return (tx || db)(TableName.HoneyToken)
      .whereIn("id", honeyTokenIds)
      .whereIn("status", [HoneyTokenStatus.Active, HoneyTokenStatus.Triggered])
      .update({ status: HoneyTokenStatus.Unavailable, lastCheckError: reason.slice(0, 512) })
      .returning("id");
  };

  // Unlike countByProjectId, includes tokens in deleted environments, matching countByOrgId.
  const countByProjectIdIncludingDeletedEnvironments = async (projectId: string, tx?: Knex) => {
    const [result] = await (tx || db.replicaNode())(TableName.HoneyToken)
      .where({ projectId })
      .whereNot("status", "revoked")
      .count<{ count: string | number }>({ count: "id" });

    return Number(result?.count ?? 0);
  };

  return {
    ...orm,
    findByFolderIds,
    countByFolderIds,
    findLiveById,
    findOneByTokenIdentifier,
    countByOrgId,
    countByProjectId,
    countByProjectIdIncludingDeletedEnvironments,
    tryMarkTriggered,
    createSecretMappings,
    deleteSecretMappingsByHoneyTokenId,
    findUnrevokedByProjectIdForCleanup,
    findUnrevokedByOrgTreeForCleanup,
    findFolderlessForCleanup,
    findByIdForCleanup,
    findPollableOpenAITokens,
    findPollableOpenAIProjects,
    setLastCheckError,
    findOpenAIProjectIdsInUse,
    isOpenAIProjectInUse,
    markUnavailable
  };
};
