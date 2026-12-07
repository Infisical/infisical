import { Knex } from "knex";

import { TDbClient } from "@app/db";
import {
  TableName,
  TUserEncryptionKeys,
  TUserEncryptionKeysInsert,
  TUserEncryptionKeysUpdate,
  TUsers
} from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { ormify, selectAllTableCols } from "@app/lib/knex";

export type TUserDALFactory = ReturnType<typeof userDALFactory>;

export const userDALFactory = (db: TDbClient) => {
  const userOrm = ormify(db, TableName.Users);
  const getUsersByFilter = async ({
    limit,
    offset,
    searchTerm,
    sortBy,
    adminsOnly
  }: {
    limit: number;
    offset: number;
    searchTerm: string;
    sortBy?: keyof TUsers;
    adminsOnly: boolean;
  }) => {
    try {
      let query = db.replicaNode()(TableName.Users).where("isGhost", "=", false);

      if (searchTerm) {
        query = query.where((qb) => {
          void qb
            .whereILike("email", `%${sanitizeSqlLikeString(searchTerm)}%`)
            .orWhereILike("firstName", `%${sanitizeSqlLikeString(searchTerm)}%`)
            .orWhereILike("lastName", `%${sanitizeSqlLikeString(searchTerm)}%`)
            .orWhereRaw('lower("username") like ?', `%${sanitizeSqlLikeString(searchTerm)}%`);
        });
      }

      if (adminsOnly) {
        query = query.where("superAdmin", true);
      }

      const countQuery = query.clone();

      if (sortBy) {
        query = query.orderBy(sortBy);
      }

      const [users, totalResult] = await Promise.all([
        query.limit(limit).offset(offset).select(selectAllTableCols(TableName.Users)),
        countQuery.count("*", { as: "count" }).first()
      ]);

      const total = Number(totalResult?.count || 0);

      return { users, total };
    } catch (error) {
      throw new DatabaseError({ error, name: "Get users by filter" });
    }
  };

  // USER ENCRYPTION FUNCTIONS
  // -------------------------
  const findUserEncKeyByUserIdsBatch = async ({ userIds }: { userIds: string[] }, tx?: Knex) => {
    try {
      return await (tx || db.replicaNode())(TableName.Users)
        .where({
          isGhost: false
        })
        .whereIn(`${TableName.Users}.id`, userIds)
        .leftJoin(TableName.UserEncryptionKey, `${TableName.Users}.id`, `${TableName.UserEncryptionKey}.userId`)
        .select(selectAllTableCols(TableName.Users))
        .select(db.ref("publicKey").withSchema(TableName.UserEncryptionKey));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user enc by user ids batch" });
    }
  };

  const findUserEncKeyByUserId = async (userId: string, tx?: Knex) => {
    try {
      const user = await (tx || db.replicaNode())(TableName.Users)
        .leftJoin(TableName.UserEncryptionKey, `${TableName.Users}.id`, `${TableName.UserEncryptionKey}.userId`)
        .where(`${TableName.Users}.id`, userId)
        .select(selectAllTableCols(TableName.Users))
        .select(
          db.ref("publicKey").withSchema(TableName.UserEncryptionKey),
          db.ref("iv").withSchema(TableName.UserEncryptionKey),
          db.ref("salt").withSchema(TableName.UserEncryptionKey),
          db.ref("tag").withSchema(TableName.UserEncryptionKey),
          db.ref("protectedKey").withSchema(TableName.UserEncryptionKey),
          db.ref("protectedKeyIV").withSchema(TableName.UserEncryptionKey),
          db.ref("protectedKeyTag").withSchema(TableName.UserEncryptionKey),
          db.ref("encryptedPrivateKey").withSchema(TableName.UserEncryptionKey)
        )
        .first();

      return user;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user enc by user id" });
    }
  };

  const createUserEncryption = async (data: TUserEncryptionKeysInsert, tx?: Knex) => {
    try {
      const [userEnc] = await (tx || db)(TableName.UserEncryptionKey).insert(data).returning("*");
      return userEnc;
    } catch (error) {
      throw new DatabaseError({ error, name: "Create user encryption" });
    }
  };

  const upsertUserEncryptionKey = async (
    userId: string,
    data: Omit<TUserEncryptionKeysUpdate, "userId">,
    tx?: Knex
  ) => {
    try {
      const [userEnc] = await (tx ? tx(TableName.UserEncryptionKey) : db(TableName.UserEncryptionKey))
        // if user insert make sure to pass all required data
        .insert({ userId, ...data } as TUserEncryptionKeys)
        .onConflict("userId")
        .merge()
        .returning("*");
      return userEnc;
    } catch (error) {
      throw new DatabaseError({ error, name: "Upsert user enc key" });
    }
  };

  return {
    ...userOrm,
    findUserEncKeyByUserIdsBatch,
    findUserEncKeyByUserId,
    upsertUserEncryptionKey,
    createUserEncryption,
    getUsersByFilter
  };
};
