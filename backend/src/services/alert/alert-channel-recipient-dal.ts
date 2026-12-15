import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { AccessScope, TableName, TAlertChannelRecipients } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify, selectAllTableCols } from "@app/lib/knex";

import { DIRECTED_ALERT_CHANNEL_TYPES } from "./alert-channel-types";
import { AlertPrincipalType } from "./alert-types";

export type TAlertChannelRecipientDALFactory = ReturnType<typeof alertChannelRecipientDALFactory>;

export const alertChannelRecipientDALFactory = (db: TDbClient) => {
  const alertChannelRecipientOrm = ormify(db, TableName.AlertChannelRecipient);

  const $disableChannelsWithoutRecipients = async (channelIds: string[], tx?: Knex): Promise<number> => {
    if (!channelIds.length) return 0;

    return (tx || db)(TableName.AlertChannel)
      .whereIn(`${TableName.AlertChannel}.id`, channelIds)
      .whereIn(`${TableName.AlertChannel}.channelType`, DIRECTED_ALERT_CHANNEL_TYPES)
      .where(`${TableName.AlertChannel}.enabled`, true)
      .whereNotExists((qb) => {
        void qb
          .select(db.raw("1"))
          .from(TableName.AlertChannelRecipient)
          .whereRaw(`"${TableName.AlertChannelRecipient}"."channelId" = "${TableName.AlertChannel}"."id"`);
      })
      .update({ enabled: false });
  };

  const findByChannelIds = async (channelIds: string[], tx?: Knex): Promise<TAlertChannelRecipients[]> => {
    try {
      if (!channelIds.length) return [];
      const recipients = await (tx || db.replicaNode())(TableName.AlertChannelRecipient)
        .whereIn(`${TableName.AlertChannelRecipient}.channelId`, channelIds)
        .select(selectAllTableCols(TableName.AlertChannelRecipient));

      return recipients as TAlertChannelRecipients[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindByChannelIds" });
    }
  };

  const findChannelConfigsWithRecipients = async (
    channelIds: string[],
    tx?: Knex
  ): Promise<
    { channelId: string; encryptedConfig: Buffer; principalType: string | null; principalId: string | null }[]
  > => {
    try {
      if (!channelIds.length) return [];
      return await (tx || db.replicaNode())(TableName.AlertChannel)
        .leftJoin(
          TableName.AlertChannelRecipient,
          `${TableName.AlertChannelRecipient}.channelId`,
          `${TableName.AlertChannel}.id`
        )
        .whereIn(`${TableName.AlertChannel}.id`, channelIds)
        .where(`${TableName.AlertChannel}.enabled`, true)
        .select(
          db.ref("id").withSchema(TableName.AlertChannel).as("channelId"),
          db.ref("encryptedConfig").withSchema(TableName.AlertChannel),
          db.ref("principalType").withSchema(TableName.AlertChannelRecipient),
          db.ref("principalId").withSchema(TableName.AlertChannelRecipient)
        );
    } catch (error) {
      throw new DatabaseError({ error, name: "FindChannelConfigsWithRecipients" });
    }
  };

  const deleteByChannelId = async (channelId: string, tx?: Knex): Promise<number> => {
    try {
      return await (tx || db)(TableName.AlertChannelRecipient)
        .where(`${TableName.AlertChannelRecipient}.channelId`, channelId)
        .del();
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteByChannelId" });
    }
  };

  // Prunes recipient rows for principals that no longer exist anywhere (a hard-deleted user or group).
  // principalId carries no FK, so nothing cascades these away on its own.
  const deleteByPrincipals = async (
    { principalType, principalIds }: { principalType: AlertPrincipalType; principalIds: string[] },
    tx?: Knex
  ): Promise<number> => {
    try {
      if (!principalIds.length) return 0;

      const deleted = (await (tx || db)(TableName.AlertChannelRecipient)
        .where(`${TableName.AlertChannelRecipient}.principalType`, principalType)
        .whereIn(`${TableName.AlertChannelRecipient}.principalId`, principalIds)
        .del()
        .returning("channelId")) as { channelId: string }[];

      await $disableChannelsWithoutRecipients([...new Set(deleted.map((row) => row.channelId))], tx);

      return deleted.length;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteByPrincipals" });
    }
  };

  const $whereUserStillInChannelScope = (qb: Knex.QueryBuilder) => {
    const principalIdAsUuid = `"${TableName.AlertChannelRecipient}"."principalId"::uuid`;

    void qb
      .select(db.raw("1"))
      .from({ ch: TableName.AlertChannel })
      .whereRaw(`"ch"."id" = "${TableName.AlertChannelRecipient}"."channelId"`)
      .whereExists((orgQb) => {
        void orgQb
          .select(db.raw("1"))
          .from({ om: TableName.Membership })
          .where("om.scope", AccessScope.Organization)
          .whereRaw(`"om"."scopeOrgId" = "ch"."orgId"`)
          .whereRaw(`"om"."actorUserId" = ${principalIdAsUuid}`);
      })
      .where((scopeQb) => {
        void scopeQb
          .whereNull("ch.projectId")
          .orWhereExists((directQb) => {
            void directQb
              .select(db.raw("1"))
              .from({ pm: TableName.Membership })
              .where("pm.scope", AccessScope.Project)
              .whereRaw(`"pm"."scopeProjectId" = "ch"."projectId"`)
              .whereRaw(`"pm"."actorUserId" = ${principalIdAsUuid}`);
          })
          .orWhereExists((viaGroupQb) => {
            void viaGroupQb
              .select(db.raw("1"))
              .from({ ugm: TableName.UserGroupMembership })
              .join({ gm: TableName.Membership }, (join) => {
                void join
                  .on("gm.actorGroupId", "ugm.groupId")
                  .andOn("gm.scope", "=", db.raw("?", [AccessScope.Project]));
              })
              .whereRaw(`"gm"."scopeProjectId" = "ch"."projectId"`)
              .whereRaw(`"ugm"."userId" = ${principalIdAsUuid}`)
              .where("ugm.isPending", false);
          });
      });
  };

  const $whereGroupStillInChannelScope = (qb: Knex.QueryBuilder) => {
    const principalIdAsUuid = `"${TableName.AlertChannelRecipient}"."principalId"::uuid`;

    void qb
      .select(db.raw("1"))
      .from({ ch: TableName.AlertChannel })
      .whereRaw(`"ch"."id" = "${TableName.AlertChannelRecipient}"."channelId"`)
      .where((scopeQb) => {
        void scopeQb
          .where((orgScopeQb) => {
            void orgScopeQb.whereNull("ch.projectId").whereExists((groupQb) => {
              void groupQb
                .select(db.raw("1"))
                .from({ g: TableName.Groups })
                .whereRaw(`"g"."id" = ${principalIdAsUuid}`)
                .whereRaw(`"g"."orgId" = "ch"."orgId"`);
            });
          })
          .orWhere((projectScopeQb) => {
            void projectScopeQb.whereNotNull("ch.projectId").whereExists((membershipQb) => {
              void membershipQb
                .select(db.raw("1"))
                .from({ pm: TableName.Membership })
                .where("pm.scope", AccessScope.Project)
                .whereRaw(`"pm"."scopeProjectId" = "ch"."projectId"`)
                .whereRaw(`"pm"."actorGroupId" = ${principalIdAsUuid}`);
            });
          });
      });
  };

  /**
   * Drops recipient rows whose principal can no longer reach the channel's scope, evaluated per
   * (principal, channel) pair. Call it after deleting a membership that can revoke access — losing an
   * org membership also prunes that org's project channels (and its sub-orgs'), losing a project
   * membership prunes only that project's channels.
   *
   * `groupIds` prunes the groups' own rows *and* their members' user rows: the recipient picker offers
   * anyone with access to the project, group-inherited included, so a user row can be backed solely by
   * a group and dies with it. Pass removed users in `userIds` when the group itself keeps its access.
   *
   * Safe to call unconditionally: a principal that still has access keeps its rows, so callers don't
   * have to work out which scopes a change actually touched.
   */
  const pruneOutOfScopeRecipients = async (
    { userIds = [], groupIds = [] }: { userIds?: string[]; groupIds?: string[] },
    tx?: Knex
  ): Promise<number> => {
    try {
      const uniqueUserIds = new Set(userIds);
      const uniqueGroupIds = [...new Set(groupIds)];
      if (!uniqueUserIds.size && !uniqueGroupIds.length) return 0;

      if (uniqueGroupIds.length) {
        const members = (await (tx || db)(TableName.UserGroupMembership)
          .whereIn(`${TableName.UserGroupMembership}.groupId`, uniqueGroupIds)
          .select(`${TableName.UserGroupMembership}.userId`)) as { userId: string }[];
        members.forEach((member) => uniqueUserIds.add(member.userId));
      }

      const deleteForPrincipals = async (principalType: AlertPrincipalType, principalIds: string[]) => {
        if (!principalIds.length) return [] as { channelId: string }[];

        return (await (tx || db)(TableName.AlertChannelRecipient)
          .where(`${TableName.AlertChannelRecipient}.principalType`, principalType)
          .whereIn(`${TableName.AlertChannelRecipient}.principalId`, principalIds)
          .whereNotExists(
            principalType === AlertPrincipalType.USER ? $whereUserStillInChannelScope : $whereGroupStillInChannelScope
          )
          .del()
          .returning("channelId")) as { channelId: string }[];
      };

      const deleted = [
        ...(await deleteForPrincipals(AlertPrincipalType.USER, [...uniqueUserIds])),
        ...(await deleteForPrincipals(AlertPrincipalType.GROUP, uniqueGroupIds))
      ];

      await $disableChannelsWithoutRecipients([...new Set(deleted.map((row) => row.channelId))], tx);

      return deleted.length;
    } catch (error) {
      throw new DatabaseError({ error, name: "PruneOutOfScopeRecipients" });
    }
  };

  // User recipients pruneOutOfScopeRecipients would drop, with the channel's org, for a sweeper to hand back to it.
  // Scans the table on the replica, so it runs under the caller's statement timeout.
  const findOutOfScopeUserRecipients = async ({
    limit,
    statementTimeoutMs
  }: {
    limit: number;
    statementTimeoutMs: number;
  }): Promise<{ orgId: string; userId: string }[]> => {
    try {
      return await db.replicaNode().transaction(async (trx) => {
        await trx.raw(`SET LOCAL statement_timeout = ${Math.floor(statementTimeoutMs)}`);
        return (await trx(TableName.AlertChannelRecipient)
          .join({ owner: TableName.AlertChannel }, "owner.id", `${TableName.AlertChannelRecipient}.channelId`)
          .where(`${TableName.AlertChannelRecipient}.principalType`, AlertPrincipalType.USER)
          .whereNotExists($whereUserStillInChannelScope)
          .distinct(
            "owner.orgId as orgId",
            db.raw(`"${TableName.AlertChannelRecipient}"."principalId"::uuid as "userId"`)
          )
          .limit(limit)) as { orgId: string; userId: string }[];
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOutOfScopeUserRecipients" });
    }
  };

  return {
    ...alertChannelRecipientOrm,
    primaryNode: () => db.primaryNode(),
    findByChannelIds,
    findChannelConfigsWithRecipients,
    findOutOfScopeUserRecipients,
    deleteByChannelId,
    deleteByPrincipals,
    pruneOutOfScopeRecipients
  };
};
