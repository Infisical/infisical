import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError, NotFoundError } from "@app/lib/errors";
import { ormify, selectAllTableCols } from "@app/lib/knex";
import { logger } from "@app/lib/logger";

import { SecretSharingType } from "./secret-sharing-types";

export type TSecretSharingDALFactory = ReturnType<typeof secretSharingDALFactory>;

export const secretSharingDALFactory = (db: TDbClient) => {
  const sharedSecretOrm = ormify(db, TableName.SecretSharing);

  const getSecretRequestById = async (id: string) => {
    const repDb = db.replicaNode();

    const secretRequest = await repDb(TableName.SecretSharing)
      .leftJoin(TableName.Organization, `${TableName.Organization}.id`, `${TableName.SecretSharing}.orgId`)
      .leftJoin(TableName.Users, `${TableName.Users}.id`, `${TableName.SecretSharing}.userId`)
      .where(`${TableName.SecretSharing}.id`, id)
      .where(`${TableName.SecretSharing}.type`, SecretSharingType.Request)
      .select(
        repDb.ref("name").withSchema(TableName.Organization).as("orgName"),
        repDb.ref("firstName").withSchema(TableName.Users).as("requesterFirstName"),
        repDb.ref("lastName").withSchema(TableName.Users).as("requesterLastName"),
        repDb.ref("username").withSchema(TableName.Users).as("requesterUsername")
      )
      .select(selectAllTableCols(TableName.SecretSharing))
      .first();

    if (!secretRequest) {
      throw new NotFoundError({
        message: `Secret request with ID '${id}' not found`
      });
    }

    return {
      ...secretRequest,
      requester: {
        organizationName: secretRequest.orgName,
        firstName: secretRequest.requesterFirstName,
        lastName: secretRequest.requesterLastName,
        username: secretRequest.requesterUsername
      }
    };
  };

  const countAllUserOrgSharedSecrets = async ({
    orgId,
    type,
    ...actorFilters
  }: {
    orgId: string;
    type: SecretSharingType;
    userId?: string;
    identityId?: string;
  }) => {
    try {
      interface CountResult {
        count: string;
      }

      const count = await db
        .replicaNode()(TableName.SecretSharing)
        .where(`${TableName.SecretSharing}.orgId`, orgId)
        .where((qb) => {
          if ("userId" in actorFilters && "identityId" in actorFilters) {
            void qb
              .where(`${TableName.SecretSharing}.userId`, actorFilters.userId)
              .orWhere(`${TableName.SecretSharing}.identityId`, actorFilters.identityId);
          } else if ("userId" in actorFilters) {
            void qb.where(`${TableName.SecretSharing}.userId`, actorFilters.userId);
          } else if ("identityId" in actorFilters) {
            void qb.where(`${TableName.SecretSharing}.identityId`, actorFilters.identityId);
          }
        })
        .where(`${TableName.SecretSharing}.type`, type)
        .count("*")
        .first();

      return parseInt((count as unknown as CountResult).count || "0", 10);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count all user-org shared secrets" });
    }
  };

  // A consumed share is soft deleted (its secret cleared) and an expired one stays until the daily prune, so
  // neither counts.
  const countActiveByActor = async (
    {
      orgId,
      type,
      userId,
      identityId
    }: { orgId: string; type: SecretSharingType; userId?: string; identityId?: string },
    tx?: Knex
  ) => {
    try {
      const query = (tx || db)(TableName.SecretSharing).where({ orgId, type }).where("expiresAt", ">", new Date());
      if (userId) void query.where({ userId });
      else if (identityId) void query.where({ identityId });
      else return 0;
      if (type === SecretSharingType.Share) {
        void query.where((qb) => {
          void qb.whereNotNull("encryptedSecret").orWhere((inner) => {
            void inner.whereNotNull("encryptedValue").whereNot("encryptedValue", "");
          });
        });
      }
      const result = (await query.count("id").first()) as { count?: string | number } | undefined;
      return Number(result?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountActiveSharedSecretsByActor" });
    }
  };

  const pruneExpiredSharedSecrets = async (tx?: Knex) => {
    logger.info(`daily-resource-cleanup: pruning expired shared secret started`);
    try {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const docs = await (tx || db)(TableName.SecretSharing)
        .where("expiresAt", "<", sevenDaysAgo)
        .andWhere("type", SecretSharingType.Share)
        .del();
      logger.info(`daily-resource-cleanup: pruning expired shared secret completed`);
      return docs;
    } catch (error) {
      throw new DatabaseError({ error, name: "pruneExpiredSharedSecrets" });
    }
  };

  const pruneExpiredSecretRequests = async (tx?: Knex) => {
    logger.info(`daily-resource-cleanup: pruning expired secret requests started`);
    try {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const docs = await (tx || db)(TableName.SecretSharing)
        .whereNotNull("expiresAt")
        .andWhere("expiresAt", "<", sevenDaysAgo)
        .andWhere("type", SecretSharingType.Request)
        .delete();

      logger.info(`daily-resource-cleanup: pruning expired secret requests completed`);

      return docs;
    } catch (error) {
      throw new DatabaseError({ error, name: "pruneExpiredSecretRequests" });
    }
  };

  const softDeleteById = async (id: string, tx?: Knex) => {
    try {
      await sharedSecretOrm.updateById(
        id,
        {
          encryptedValue: "",
          iv: "",
          tag: "",
          encryptedSecret: null
        },
        tx
      );
    } catch (error) {
      throw new DatabaseError({
        error,
        name: "Soft Delete Shared Secret"
      });
    }
  };

  return {
    ...sharedSecretOrm,
    countAllUserOrgSharedSecrets,
    pruneExpiredSharedSecrets,
    pruneExpiredSecretRequests,
    softDeleteById,
    countActiveByActor,
    getSecretRequestById
  };
};
