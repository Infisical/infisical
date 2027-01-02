import { Knex } from "knex";
import { validate as uuidValidate } from "uuid";

import { TDbClient } from "@app/db";
import { ProjectType, SecretsV2Schema, SecretType, TableName, TSecretsV2, TSecretsV2Update } from "@app/db/schemas";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { applyJitter, utcDayStamp } from "@app/lib/dates";
import { BadRequestError, DatabaseError, NotFoundError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import {
  buildFindFilter,
  ormify,
  selectAllTableCols,
  sqlNestRelationships,
  TFindFilter,
  TFindOpt
} from "@app/lib/knex";
import { OrderByDirection } from "@app/lib/types";
import type { TFindSecretsByFolderIdsFilter } from "@app/services/secret-v2-bridge/secret-v2-bridge-types";
import { SecretSortField } from "@app/services/secret/secret-types";

import { SECRET_CIPHERTEXT_OVERHEAD_BYTES, TFolderBytes } from "./secret-size-limit-fns";

export type TSecretV2BridgeDALFactory = ReturnType<typeof secretV2BridgeDALFactory>;
interface TSecretV2DalArg {
  db: TDbClient;
  keyStore: TKeyStoreFactory;
}

export const SECRET_DAL_TTL = () => applyJitter(10 * 60, 2 * 60);
export const SECRET_DAL_VERSION_TTL = "15m";
export const MAX_SECRET_CACHE_BYTES = 25 * 1024 * 1024;
export const LARGE_SECRET_CACHE_LOG_BYTES = 1024 * 1024;

const SECRET_V2_COLUMNS = Object.keys(SecretsV2Schema.shape) as (keyof TSecretsV2)[];

// Same output as SecretsV2Schema.parse for a row selected with selectAllTableCols, without parsing every row.
const pickSecretV2Columns = (row: TSecretsV2) => {
  const secret: Record<string, unknown> = {};
  for (const column of SECRET_V2_COLUMNS) secret[column] = row[column];
  return secret as TSecretsV2;
};

export const secretV2BridgeDALFactory = ({ db, keyStore }: TSecretV2DalArg) => {
  const secretOrm = ormify(db, TableName.SecretV2);

  const invalidateSecretCacheByProjectId = async (projectId: string, tx?: Knex) => {
    const secretDalVersionKey = KeyStorePrefixes.SecretDalVersion(projectId);
    await keyStore.pgIncrementBy(secretDalVersionKey, { incr: 1, tx, expiry: SECRET_DAL_VERSION_TTL });
    await keyStore.deleteItem(KeyStorePrefixes.SecretEtag(projectId, utcDayStamp()));

    // When a source project's secrets change, target projects that consume them
    // via cross-project grants must also be invalidated so they don't serve
    // stale source values from cache.
    const targetGrants = await (tx || db.replicaNode())(TableName.ProjectFolderGrant)
      .where("sourceProjectId", projectId)
      .select("targetProjectId")
      .groupBy("targetProjectId");

    const stamp = utcDayStamp();
    await Promise.all(
      targetGrants.map(async ({ targetProjectId }) => {
        const targetVersionKey = KeyStorePrefixes.SecretDalVersion(targetProjectId);
        await keyStore.pgIncrementBy(targetVersionKey, { incr: 1, tx, expiry: SECRET_DAL_VERSION_TTL });
        await keyStore.deleteItem(KeyStorePrefixes.SecretEtag(targetProjectId, stamp));
      })
    );
  };

  const findOne = async (filter: Partial<TSecretsV2>, tx?: Knex) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.SecretV2)
        // eslint-disable-next-line @typescript-eslint/no-misused-promises
        .where(buildFindFilter(filter, TableName.SecretV2))
        .leftJoin(
          TableName.SecretV2JnTag,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`
        )
        .leftJoin(
          TableName.SecretTag,
          `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`,
          `${TableName.SecretTag}.id`
        )
        .leftJoin(
          TableName.SecretRotationV2SecretMapping,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretRotationV2SecretMapping}.secretId`
        )
        .leftJoin(
          TableName.HoneyTokenSecretMapping,
          `${TableName.SecretV2}.id`,
          `${TableName.HoneyTokenSecretMapping}.secretId`
        )
        .select(selectAllTableCols(TableName.SecretV2))
        .select(db.ref("id").withSchema(TableName.SecretTag).as("tagId"))
        .select(db.ref("color").withSchema(TableName.SecretTag).as("tagColor"))
        .select(db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug"))
        .select(db.ref("rotationId").withSchema(TableName.SecretRotationV2SecretMapping))
        .select(db.ref("honeyTokenId").withSchema(TableName.HoneyTokenSecretMapping).as("honeyTokenId"));
      const data = sqlNestRelationships({
        data: docs,
        key: "id",
        parentMapper: (el) => ({
          _id: el.id,
          ...SecretsV2Schema.parse(el),
          isHoneyTokenSecret: Boolean(el.honeyTokenId),
          isRotatedSecret: Boolean(el.rotationId),
          rotationId: el.rotationId
        }),
        childrenMapper: [
          {
            key: "tagId",
            label: "tags" as const,
            mapper: ({ tagId: id, tagColor: color, tagSlug: slug }) => ({
              id,
              color,
              slug,
              name: slug
            })
          }
        ]
      });
      return data?.[0];
    } catch (error) {
      throw new DatabaseError({ error, name: `${TableName.SecretV2}: FindOne` });
    }
  };

  const find = async (filter: TFindFilter<TSecretsV2 & { projectId?: string }>, opts: TFindOpt<TSecretsV2> = {}) => {
    const { offset, limit, sort, tx } = opts;
    try {
      const query = (tx || db.replicaNode())(TableName.SecretV2)
        // eslint-disable-next-line @typescript-eslint/no-misused-promises
        .where(buildFindFilter(filter))
        .leftJoin(
          TableName.SecretV2JnTag,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`
        )
        .leftJoin(
          TableName.SecretTag,
          `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`,
          `${TableName.SecretTag}.id`
        )
        .leftJoin(TableName.ResourceMetadata, `${TableName.SecretV2}.id`, `${TableName.ResourceMetadata}.secretId`)
        .leftJoin(
          TableName.SecretRotationV2SecretMapping,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretRotationV2SecretMapping}.secretId`
        )
        .leftJoin(
          TableName.HoneyTokenSecretMapping,
          `${TableName.SecretV2}.id`,
          `${TableName.HoneyTokenSecretMapping}.secretId`
        )
        .leftJoin(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .leftJoin(TableName.Environment, function joinActiveEnvForFolder() {
          this.on(`${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`).andOnNull(
            `${TableName.Environment}.deleteAfter`
          );
        })
        .select(
          db.ref("id").withSchema(TableName.ResourceMetadata).as("metadataId"),
          db.ref("key").withSchema(TableName.ResourceMetadata).as("metadataKey"),
          db.ref("encryptedValue").withSchema(TableName.ResourceMetadata).as("metadataEncryptedValue"),
          db.ref("value").withSchema(TableName.ResourceMetadata).as("metadataValue")
        )
        .select(selectAllTableCols(TableName.SecretV2))
        .select(db.ref("projectId").withSchema(TableName.Environment).as("environmentProjectId"))
        .select(db.ref("id").withSchema(TableName.SecretTag).as("tagId"))
        .select(db.ref("color").withSchema(TableName.SecretTag).as("tagColor"))
        .select(db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug"))
        .select(db.ref("rotationId").withSchema(TableName.SecretRotationV2SecretMapping))
        .select(db.ref("honeyTokenId").withSchema(TableName.HoneyTokenSecretMapping).as("honeyTokenId"));

      if (filter?.projectId) {
        void query.where(`${TableName.Environment}.projectId`, filter.projectId);
      }

      if (limit) void query.limit(limit);
      if (offset) void query.offset(offset);
      if (sort) {
        void query.orderBy(sort.map(([column, order, nulls]) => ({ column: column as string, order, nulls })));
      }
      // Secondary ordering for deterministic metadata/tag order with LEFT JOINs (matches findByFolderIds)
      void query
        .orderBy(`${TableName.ResourceMetadata}.createdAt`, "asc", "first")
        .orderBy(`${TableName.ResourceMetadata}.id`, "asc", "first")
        .orderBy(`${TableName.SecretTag}.createdAt`, "asc", "first")
        .orderBy(`${TableName.SecretTag}.id`, "asc", "first");

      const docs = await query;
      const data = sqlNestRelationships({
        data: docs,
        key: "id",
        parentMapper: (el) => ({
          _id: el.id,
          ...pickSecretV2Columns(el),
          isHoneyTokenSecret: Boolean(el.honeyTokenId),
          rotationId: el.rotationId,
          isRotatedSecret: Boolean(el.rotationId),
          projectId: el.environmentProjectId
        }),
        childrenMapper: [
          {
            key: "tagId",
            label: "tags" as const,
            mapper: ({ tagId: id, tagColor: color, tagSlug: slug }) => ({
              id,
              color,
              slug,
              name: slug
            })
          },
          {
            key: "metadataId",
            label: "secretMetadata" as const,
            mapper: ({ metadataKey, metadataValue, metadataEncryptedValue, metadataId }) => ({
              id: metadataId,
              key: metadataKey,
              value: metadataValue,
              encryptedValue: metadataEncryptedValue
            })
          }
        ]
      });

      return data;
    } catch (error) {
      throw new DatabaseError({ error, name: `${TableName.SecretV2}: Find` });
    }
  };

  const update = async (filter: Partial<TSecretsV2>, data: Omit<TSecretsV2Update, "version">, tx?: Knex) => {
    try {
      const sec = await (tx || db)(TableName.SecretV2)
        .where(filter)
        .update(data)
        .increment("version", 1)
        .returning("*");
      return sec;
    } catch (error) {
      throw new DatabaseError({ error, name: "update secret" });
    }
  };

  const bulkUpdate = async (
    data: Array<{ filter: Partial<TSecretsV2>; data: TSecretsV2Update }>,

    tx?: Knex
  ) => {
    try {
      const secs: TSecretsV2[] = [];

      for await (const { filter, data: updateData } of data) {
        const [doc] = await (tx || db)(TableName.SecretV2)
          .where(filter)
          .update(updateData)
          .increment("version", 1)
          .returning("*");
        if (!doc) throw new BadRequestError({ message: "Failed to update document" });
        secs.push(doc);
      }

      return secs;
    } catch (error) {
      throw new DatabaseError({ error, name: "bulk update secret" });
    }
  };

  const bulkUpdateById = async (
    data: Array<{ filter: Pick<TSecretsV2, "id"> & Partial<TSecretsV2>; data: TSecretsV2Update }>,
    tx?: Knex
  ) => {
    try {
      if (data.length === 0) return [];

      const ids = data.map(({ filter }) => filter.id);

      const existingSecrets = await (tx || db)(TableName.SecretV2).whereIn("id", ids).select("*");

      const existingById = new Map(existingSecrets.map((s) => [s.id, s]));

      const rowsToUpsert = data.map(({ filter, data: updateData }) => {
        const existing = existingById.get(filter.id);
        if (!existing) throw new BadRequestError({ message: "Failed to update document" });

        return {
          ...existing,
          ...updateData,
          version: existing.version + 1
        };
      });

      const updatedSecrets = await (tx || db)(TableName.SecretV2)
        .insert(rowsToUpsert)
        .onConflict("id")
        .merge()
        .returning("*");

      if (updatedSecrets.length !== data.length) {
        throw new BadRequestError({ message: "Failed to update some documents" });
      }

      return updatedSecrets;
    } catch (error) {
      throw new DatabaseError({ error, name: "bulk update secret by id" });
    }
  };

  const bulkUpdateNoVersionIncrement = async (data: TSecretsV2[], tx?: Knex) => {
    try {
      const existingSecrets = await secretOrm.find(
        {
          $in: {
            id: data.map((el) => el.id)
          }
        },
        { tx }
      );

      if (existingSecrets.length !== data.length) {
        throw new NotFoundError({ message: "One or more secrets was not found" });
      }

      if (data.length === 0) return [];

      const updatedSecrets = await (tx || db)(TableName.SecretV2)
        .insert(data)
        .onConflict("id") // this will cause a conflict then merge the data
        .merge() // Merge the data with the existing data
        .returning("*");

      return updatedSecrets;
    } catch (error) {
      throw new DatabaseError({ error, name: "bulk update secret" });
    }
  };

  const deleteMany = async (
    data: Array<{ key: string; type: SecretType }>,
    folderId: string,
    userId: string,
    tx?: Knex
  ) => {
    try {
      const deletedSecrets = await (tx || db)(TableName.SecretV2)
        .where({ folderId })
        .where((bd) => {
          data.forEach((el) => {
            void bd.orWhere({
              key: el.key,
              type: el.type,
              ...(el.type === SecretType.Personal ? { userId } : {})
            });
            // if shared is getting deleted then personal ones also should be deleted
            if (el.type === SecretType.Shared) {
              void bd.orWhere({
                key: el.key,
                type: SecretType.Personal
              });
            }
          });
        })
        .delete()
        .returning("*");
      return deletedSecrets;
    } catch (error) {
      throw new DatabaseError({ error, name: "delete many secret" });
    }
  };

  const findByFolderId = async (dto: { folderId: string; userId?: string; tx?: Knex }) => {
    try {
      const { folderId, tx } = dto;
      let { userId } = dto;
      // check if not uui then userId id is null (corner case because service token's ID is not UUI in effort to keep backwards compatibility from mongo
      if (userId && !uuidValidate(userId)) {
        // eslint-disable-next-line
        userId = undefined;
      }

      const execQueries = async (conn: Knex) => {
        const secrets = await conn(TableName.SecretV2)
          .where({ folderId })
          .where((bd) => {
            void bd
              .whereNull(`${TableName.SecretV2}.userId`)
              .orWhere({ [`${TableName.SecretV2}.userId` as "userId"]: userId || null });
          })
          .select(selectAllTableCols(TableName.SecretV2))
          .orderBy(`${TableName.SecretV2}.key`, "asc");

        if (!secrets.length) return [];

        // Use a subquery instead of expanding IDs into bind parameters,
        // so the query stays safe regardless of folder size.
        const secretIdsSubquery = conn(TableName.SecretV2)
          .select("id")
          .where({ folderId })
          .where((bd) => {
            void bd
              .whereNull(`${TableName.SecretV2}.userId`)
              .orWhere({ [`${TableName.SecretV2}.userId` as "userId"]: userId || null });
          });

        const tagRows = await conn(TableName.SecretV2JnTag)
          .whereIn(`${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`, secretIdsSubquery)
          .join(TableName.SecretTag, `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`, `${TableName.SecretTag}.id`)
          .select(
            db.ref(`${TableName.SecretV2}Id`).withSchema(TableName.SecretV2JnTag).as("secretId"),
            db.ref("id").withSchema(TableName.SecretTag).as("tagId"),
            db.ref("color").withSchema(TableName.SecretTag).as("tagColor"),
            db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug"),
            db.ref("createdAt").withSchema(TableName.SecretTag).as("tagCreatedAt")
          )
          .orderBy(`${TableName.SecretTag}.createdAt`, "asc")
          .orderBy(`${TableName.SecretTag}.id`, "asc");

        const metadataRows = await conn(TableName.ResourceMetadata)
          .whereIn("secretId", secretIdsSubquery)
          .select(
            db.ref("id").withSchema(TableName.ResourceMetadata).as("metadataId"),
            db.ref("key").withSchema(TableName.ResourceMetadata).as("metadataKey"),
            db.ref("value").withSchema(TableName.ResourceMetadata).as("metadataValue"),
            db.ref("encryptedValue").withSchema(TableName.ResourceMetadata).as("metadataEncryptedValue"),
            db.ref("secretId").withSchema(TableName.ResourceMetadata)
          )
          .orderBy(`${TableName.ResourceMetadata}.createdAt`, "asc")
          .orderBy(`${TableName.ResourceMetadata}.id`, "asc");

        // Deduplicate tags by tagId per secret: the junction table has no unique
        // constraint on the FK pair, and the PIT update path can reinsert duplicates.
        const tagsBySecretId = new Map<string, { id: string; color: string; slug: string; name: string }[]>();
        const seenTags = new Set<string>();
        for (const t of tagRows) {
          const sid = t.secretId;
          const dedupeKey = `${sid}:${t.tagId}`;
          // eslint-disable-next-line no-continue
          if (seenTags.has(dedupeKey)) continue;
          seenTags.add(dedupeKey);

          let arr = tagsBySecretId.get(sid);
          if (!arr) {
            arr = [];
            tagsBySecretId.set(sid, arr);
          }
          arr.push({
            id: t.tagId,
            color: t.tagColor ?? "",
            slug: t.tagSlug,
            name: t.tagSlug
          });
        }

        const metaBySecretId = new Map<
          string,
          { id: string; key: string; value: string | null; encryptedValue: Buffer | null }[]
        >();
        const seenMeta = new Set<string>();
        for (const m of metadataRows) {
          const sid = m.secretId as string;
          const dedupeKey = `${sid}:${m.metadataId}`;
          // eslint-disable-next-line no-continue
          if (seenMeta.has(dedupeKey)) continue;
          seenMeta.add(dedupeKey);

          let arr = metaBySecretId.get(sid);
          if (!arr) {
            arr = [];
            metaBySecretId.set(sid, arr);
          }
          arr.push({
            id: m.metadataId,
            key: m.metadataKey,
            value: m.metadataValue as string | null,
            encryptedValue: m.metadataEncryptedValue as Buffer | null
          });
        }

        return secrets.map((el) => ({
          _id: el.id,
          ...SecretsV2Schema.parse(el),
          tags: tagsBySecretId.get(el.id) ?? [],
          secretMetadata: metaBySecretId.get(el.id) ?? []
        }));
      };

      if (tx) {
        return await execQueries(tx);
      }

      // Wrap in a read-only REPEATABLE READ transaction so all three queries
      // see the same snapshot, matching the consistency the old single-JOIN had.
      return await db.replicaNode().transaction(
        async (replicaTx) => {
          await replicaTx.raw("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
          return execQueries(replicaTx);
        },
        { isolationLevel: "repeatable read", readOnly: true }
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "get all secret" });
    }
  };

  const getSecretTags = async (secretId: string, tx?: Knex) => {
    try {
      const tags = await (tx || db.replicaNode())(TableName.SecretV2JnTag)
        .join(TableName.SecretTag, `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`, `${TableName.SecretTag}.id`)
        .where({ [`${TableName.SecretV2}Id` as const]: secretId })
        .select(db.ref("id").withSchema(TableName.SecretTag).as("tagId"))
        .select(db.ref("color").withSchema(TableName.SecretTag).as("tagColor"))
        .select(db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug"));

      return tags.map((el) => ({
        id: el.tagId,
        color: el.tagColor,
        slug: el.tagSlug,
        name: el.tagSlug
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "get secret tags" });
    }
  };

  const selectSecretTags = (subQuery: Knex.QueryBuilder) =>
    subQuery
      .select(db.raw("1"))
      .from(TableName.SecretV2JnTag)
      .join(TableName.SecretTag, `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`, `${TableName.SecretTag}.id`)
      .whereRaw(`??.?? = ??.??`, [TableName.SecretV2JnTag, `${TableName.SecretV2}Id`, TableName.SecretV2, "id"]);

  const whereSecretHasTagSlugs = (bd: Knex.QueryBuilder, slugs: string[]) =>
    bd.whereExists((subQuery) => {
      void selectSecretTags(subQuery).whereIn(`${TableName.SecretTag}.slug`, slugs);
    });

  const whereSecretMatchesSearch = (
    bd: Knex.QueryBuilder,
    {
      search,
      includeTagsInSearch,
      includeMetadataInSearch
    }: { search?: string; includeTagsInSearch?: boolean; includeMetadataInSearch?: boolean }
  ) => {
    if (!search) return;
    const searchPattern = `%${sanitizeSqlLikeString(search)}%`;
    void bd.where((searchBd) => {
      void searchBd.whereILike(`${TableName.SecretV2}.key`, searchPattern);
      if (includeTagsInSearch) {
        void searchBd.orWhereExists((subQuery) => {
          void selectSecretTags(subQuery).whereILike(`${TableName.SecretTag}.slug`, searchPattern);
        });
      }
      if (includeMetadataInSearch) {
        void searchBd.orWhereExists((subQuery) => {
          void subQuery
            .select(db.raw("1"))
            .from(TableName.ResourceMetadata)
            .whereRaw(`??.?? = ??.??`, [TableName.ResourceMetadata, "secretId", TableName.SecretV2, "id"])
            .where((metadataBd) => {
              void metadataBd
                .whereILike(`${TableName.ResourceMetadata}.key`, searchPattern)
                .orWhereILike(`${TableName.ResourceMetadata}.value`, searchPattern);
            });
        });
      }
    });
  };

  // get unique secret count by folder IDs
  // Reads the primary without a transaction, since it guards a write and a lagging replica would undercount.
  const sumSecretBytesInFolder = async (folderId: string, tx?: Knex): Promise<TFolderBytes> => {
    try {
      const conn = tx || db.primaryNode();
      const fieldBytes = (column: string) =>
        `GREATEST(COALESCE(octet_length(${column}), 0) - ${SECRET_CIPHERTEXT_OVERHEAD_BYTES}, 0)`;
      const owner = (table: string) =>
        `CASE WHEN "${table}"."type" = '${SecretType.Personal}' THEN "${table}"."userId" END`;
      // Metadata is stored and returned per secret, so it counts like the value.
      const [secretRows, metadataRows] = (await Promise.all([
        conn(TableName.SecretV2)
          .where({ folderId })
          .select(
            db.raw(`${owner(TableName.SecretV2)} AS "personalUserId"`),
            db.raw(
              `COALESCE(SUM(octet_length("key") + ${fieldBytes(`"encryptedValue"`)} + ${fieldBytes(`"encryptedComment"`)}), 0)::bigint AS "total"`
            )
          )
          .groupByRaw(owner(TableName.SecretV2)),
        conn(TableName.ResourceMetadata)
          .join(TableName.SecretV2, `${TableName.SecretV2}.id`, `${TableName.ResourceMetadata}.secretId`)
          .where(`${TableName.SecretV2}.folderId`, folderId)
          .select(
            db.raw(`${owner(TableName.SecretV2)} AS "personalUserId"`),
            db.raw(
              `COALESCE(SUM(octet_length("${TableName.ResourceMetadata}"."key") + COALESCE(octet_length("${TableName.ResourceMetadata}"."value"), 0) + ${fieldBytes(`"${TableName.ResourceMetadata}"."encryptedValue"`)}), 0)::bigint AS "total"`
            )
          )
          .groupByRaw(owner(TableName.SecretV2))
      ])) as unknown as { personalUserId: string | null; total: string | number }[][];
      const bytes: TFolderBytes = { shared: 0, personalByUserId: {} };
      for (const { personalUserId, total } of [...secretRows, ...metadataRows]) {
        if (personalUserId) {
          bytes.personalByUserId[personalUserId] = (bytes.personalByUserId[personalUserId] ?? 0) + Number(total);
        } else {
          bytes.shared += Number(total);
        }
      }
      return bytes;
    } catch (error) {
      throw new DatabaseError({ error, name: "sum secret bytes in folder" });
    }
  };

  const countByFolderIds = async (
    folderIds: string[],
    userId?: string,
    tx?: Knex,
    filters?: {
      search?: string;
      tagSlugs?: string[];
      includeTagsInSearch?: boolean;
      includeMetadataInSearch?: boolean;
      excludeRotatedSecrets?: boolean;
    }
  ) => {
    try {
      // check if not uui then userId id is null (corner case because service token's ID is not UUI in effort to keep backwards compatibility from mongo)
      if (userId && !uuidValidate(userId)) {
        // eslint-disable-next-line no-param-reassign
        userId = undefined;
      }

      const query = (tx || db.replicaNode())(TableName.SecretV2)
        .leftJoin(
          TableName.SecretRotationV2SecretMapping,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretRotationV2SecretMapping}.secretId`
        )
        .leftJoin(
          TableName.HoneyTokenSecretMapping,
          `${TableName.SecretV2}.id`,
          `${TableName.HoneyTokenSecretMapping}.secretId`
        )
        .whereIn("folderId", folderIds)
        .where((bd) => {
          whereSecretMatchesSearch(bd, filters ?? {});
        })
        .where((bd) => {
          void bd.whereNull(`${TableName.SecretV2}.userId`);
          // scott: removing this as we don't need to count overrides
          // and there is currently a bug when you move secrets that doesn't move the override so this can skew count
          // .orWhere({ [`${TableName.SecretV2}.userId` as "userId"]: userId || null });
        })
        .countDistinct(`${TableName.SecretV2}.key`);

      const slugs = filters?.tagSlugs?.filter(Boolean);
      if (slugs?.length) {
        void query.where((bd) => {
          void whereSecretHasTagSlugs(bd, slugs);
        });
      }

      if (filters?.excludeRotatedSecrets) {
        void query.whereNull(`${TableName.SecretRotationV2SecretMapping}.secretId`);
      }

      const secrets = await query;
      // @ts-expect-error not inferred by knex
      return Number(secrets[0]?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "get folder secret count" });
    }
  };

  const countKeysNotInFolder = async (
    pairs: { sourceFolderId: string; destinationFolderId: string }[],
    tx?: Knex
  ): Promise<{ sourceFolderId: string; destinationFolderId: string; count: number }[]> => {
    if (!pairs.length) return [];
    try {
      const conn = tx || db.replicaNode();
      const rows = await conn
        .from(
          conn.raw(
            `(values ${pairs.map(() => "(?::uuid, ?::uuid)").join(", ")}) as pairs("sourceFolderId", "destinationFolderId")`,
            pairs.flatMap(({ sourceFolderId, destinationFolderId }) => [sourceFolderId, destinationFolderId])
          )
        )
        .join(`${TableName.SecretV2} as source`, "source.folderId", "pairs.sourceFolderId")
        .where("source.type", SecretType.Shared)
        .whereNotExists((qb) => {
          void qb
            .select(conn.raw("1"))
            .from(`${TableName.SecretV2} as destination`)
            .whereRaw('destination."folderId" = pairs."destinationFolderId"')
            .whereRaw("destination.key = source.key")
            .where("destination.type", SecretType.Shared);
        })
        .groupBy("pairs.sourceFolderId", "pairs.destinationFolderId")
        .select(
          "pairs.sourceFolderId",
          "pairs.destinationFolderId",
          conn.raw("count(distinct source.key)::int as count")
        );
      return rows as { sourceFolderId: string; destinationFolderId: string; count: number }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "count imported secret keys" });
    }
  };

  const findMetadataByFolderIds = async ({
    folderIds,
    afterId,
    limit
  }: {
    folderIds: string[];
    afterId?: string;
    limit: number;
  }) => {
    try {
      // Page secret rows before loading tags. Joining tags before LIMIT would
      // split one secret across pages; paging distinct keys would be unbounded
      // when many folders contain the same key. No encrypted columns are read.
      const query = db
        .replicaNode()(TableName.SecretV2)
        .select("id", "key", "folderId", "type")
        .select<
          (Pick<TSecretsV2, "id" | "key" | "folderId" | "type"> & {
            isHoneyTokenSecret: boolean;
            isRotatedSecret: boolean;
          })[]
        >(
          db.raw<{ isHoneyTokenSecret: boolean; isRotatedSecret: boolean }[]>(
            `EXISTS (SELECT 1 FROM ?? WHERE ??."secretId" = ??."id") AS "isHoneyTokenSecret",
           EXISTS (SELECT 1 FROM ?? WHERE ??."secretId" = ??."id") AS "isRotatedSecret"`,
            [
              TableName.HoneyTokenSecretMapping,
              TableName.HoneyTokenSecretMapping,
              TableName.SecretV2,
              TableName.SecretRotationV2SecretMapping,
              TableName.SecretRotationV2SecretMapping,
              TableName.SecretV2
            ]
          )
        )
        .whereIn("folderId", folderIds)
        .where("type", SecretType.Shared)
        .whereNull("userId")
        .orderBy("id", "asc")
        .limit(limit);

      if (afterId) void query.where("id", ">", afterId);
      const secrets = await query;
      if (!secrets.length) return [];
      const tags = await db
        .replicaNode()(TableName.SecretV2JnTag)
        .join(TableName.SecretTag, `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`, `${TableName.SecretTag}.id`)
        .whereIn(
          `${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`,
          secrets.map(({ id }) => id)
        )
        .select<{ secretId: string; slug: string }[]>(
          db.ref(`${TableName.SecretV2}Id`).withSchema(TableName.SecretV2JnTag).as("secretId"),
          db.ref("slug").withSchema(TableName.SecretTag)
        );
      const tagsBySecretId = new Map<string, string[]>();
      tags.forEach((tag) => {
        const { secretId } = tag;
        const slugs = tagsBySecretId.get(secretId) ?? [];
        slugs.push(tag.slug);
        tagsBySecretId.set(secretId, slugs);
      });
      return secrets.map((secret) => ({ ...secret, tagSlugs: tagsBySecretId.get(secret.id) ?? [] }));
    } catch (error) {
      throw new DatabaseError({ error, name: "findMetadataByFolderIds" });
    }
  };

  const findSharedKeysWithTags = async (folderIds: string[]) => {
    try {
      const conn = db.replicaNode();
      return await conn(TableName.SecretV2)
        .whereIn(`${TableName.SecretV2}.folderId`, folderIds)
        .where(`${TableName.SecretV2}.type`, SecretType.Shared)
        .leftJoin(
          TableName.SecretV2JnTag,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`
        )
        .leftJoin(
          TableName.SecretTag,
          `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`,
          `${TableName.SecretTag}.id`
        )
        .groupBy(`${TableName.SecretV2}.id`)
        .select<{ id: string; key: string; folderId: string; tagSlugs: string[] }[]>(
          db.ref("id").withSchema(TableName.SecretV2),
          db.ref("key").withSchema(TableName.SecretV2),
          db.ref("folderId").withSchema(TableName.SecretV2),
          conn.raw(`array_remove(array_agg(??), NULL) as "tagSlugs"`, [`${TableName.SecretTag}.slug`])
        );
    } catch (error) {
      throw new DatabaseError({ error, name: "Find shared secret keys with tags" });
    }
  };

  const findFolderIdsWithSecrets = async (folderIds: string[], tx?: Knex) => {
    try {
      if (!folderIds.length) return [];
      const docs = await (tx || db.replicaNode())(TableName.SecretV2)
        .whereIn("folderId", folderIds)
        .whereNull("userId")
        .distinct("folderId");
      return (docs as { folderId: string }[]).map((doc) => doc.folderId);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find folder ids with secrets" });
    }
  };

  // Reads the primary: a caller deciding what to delete must not mistake a secret the replica has not caught up on for a missing one.
  const findExistingIds = async (ids: string[], tx?: Knex) => {
    try {
      if (!ids.length) return [];
      const docs = await (tx || db)(TableName.SecretV2).whereIn("id", ids).select("id");
      return (docs as { id: string }[]).map((doc) => doc.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find existing secret ids" });
    }
  };

  // This method currently uses too many joins which is not performant, in case we need to add more filters we should consider refactoring this method
  const findByFolderIds = async (dto: {
    folderIds: string[];
    userId?: string;
    tx?: Knex;
    filters?: TFindSecretsByFolderIdsFilter;
  }) => {
    const { folderIds, tx, filters } = dto;
    const timestampOrderBy =
      filters?.orderBy === SecretSortField.CreatedAt || filters?.orderBy === SecretSortField.UpdatedAt
        ? filters.orderBy
        : undefined;
    const sortDirection = filters?.orderDirection ?? OrderByDirection.ASC;
    let { userId } = dto;
    try {
      // check if not uui then userId id is null (corner case because service token's ID is not UUI in effort to keep backwards compatibility from mongo)
      if (userId && !uuidValidate(userId)) {
        // eslint-disable-next-line no-param-reassign
        userId = undefined;
      }

      const query = (tx || db.replicaNode())(TableName.SecretV2)
        .whereIn(`${TableName.SecretV2}.folderId`, folderIds)
        .where((bd) => {
          whereSecretMatchesSearch(bd, filters ?? {});

          if (filters?.keys) {
            void bd.whereIn(`${TableName.SecretV2}.key`, filters.keys);
          }
        })
        .where((bd) => {
          void bd
            .whereNull(`${TableName.SecretV2}.userId`)
            .orWhere({ [`${TableName.SecretV2}.userId` as "userId"]: userId || null });
        })
        .leftJoin(
          TableName.SecretV2JnTag,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`
        )
        .leftJoin(
          TableName.SecretTag,
          `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`,
          `${TableName.SecretTag}.id`
        )
        .leftJoin(TableName.ResourceMetadata, `${TableName.SecretV2}.id`, `${TableName.ResourceMetadata}.secretId`)
        .leftJoin(
          TableName.SecretRotationV2SecretMapping,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretRotationV2SecretMapping}.secretId`
        )
        .leftJoin(
          TableName.HoneyTokenSecretMapping,
          `${TableName.SecretV2}.id`,
          `${TableName.HoneyTokenSecretMapping}.secretId`
        )
        .leftJoin(TableName.Reminder, `${TableName.SecretV2}.id`, `${TableName.Reminder}.secretId`)
        .where((qb) => {
          if (filters?.metadataFilter && filters.metadataFilter.length > 0) {
            filters.metadataFilter.forEach((meta) => {
              void qb.whereExists((subQuery) => {
                void subQuery
                  .select("secretId")
                  .from(TableName.ResourceMetadata)
                  .whereRaw(`"${TableName.ResourceMetadata}"."secretId" = "${TableName.SecretV2}"."id"`)
                  .where(`${TableName.ResourceMetadata}.key`, meta.key)
                  .where(`${TableName.ResourceMetadata}.value`, meta.value)
                  .whereNotNull(`${TableName.ResourceMetadata}.value`);
              });
            });
          }
        })
        .select(selectAllTableCols(TableName.SecretV2))
        .select(db.ref("id").withSchema(TableName.Reminder).as("reminderId"))
        .select(db.ref("message").withSchema(TableName.Reminder).as("reminderNote"))
        .select(db.ref("repeatDays").withSchema(TableName.Reminder).as("reminderRepeatDays"))
        .select(db.ref("nextReminderDate").withSchema(TableName.Reminder).as("nextReminderDate"))
        .select(db.ref("id").withSchema(TableName.SecretTag).as("tagId"))
        .select(db.ref("color").withSchema(TableName.SecretTag).as("tagColor"))
        .select(db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug"))
        .select(db.ref("createdAt").withSchema(TableName.SecretTag).as("tagCreatedAt"))
        .select(
          db.ref("id").withSchema(TableName.ResourceMetadata).as("metadataId"),
          db.ref("key").withSchema(TableName.ResourceMetadata).as("metadataKey"),
          db.ref("value").withSchema(TableName.ResourceMetadata).as("metadataValue"),
          db.ref("encryptedValue").withSchema(TableName.ResourceMetadata).as("metadataEncryptedValue"),
          db.ref("createdAt").withSchema(TableName.ResourceMetadata).as("metadataCreatedAt")
        )
        .select(db.ref("rotationId").withSchema(TableName.SecretRotationV2SecretMapping))
        .select(db.ref("honeyTokenId").withSchema(TableName.HoneyTokenSecretMapping).as("honeyTokenId"))
        .where((bd) => {
          const slugs = filters?.tagSlugs?.filter(Boolean);
          if (slugs && slugs.length > 0) {
            void whereSecretHasTagSlugs(bd, slugs);
          }
        })
        .where((bd) => {
          if (filters?.excludeRotatedSecrets) {
            void bd.whereNull(`${TableName.SecretRotationV2SecretMapping}.secretId`);
          }
        })
        // Secondary order by createdAt+id for deterministic tag/metadata order with LEFT JOINs.
        .orderBy("key", filters?.orderDirection ?? OrderByDirection.ASC)
        .orderBy(`${TableName.ResourceMetadata}.createdAt`, "asc", "first")
        .orderBy(`${TableName.ResourceMetadata}.id`, "asc", "first")
        .orderBy(`${TableName.SecretTag}.createdAt`, "asc", "first")
        .orderBy(`${TableName.SecretTag}.id`, "asc", "first");

      if (timestampOrderBy) {
        const sortFolderIds = filters?.sortFolderIds ?? folderIds;
        const sortFolderBindings = Object.fromEntries(
          sortFolderIds.map((folderId, index) => [`sortFolderId${index}`, folderId])
        );
        const sortFolderPlaceholders = sortFolderIds.map((_, index) => `:sortFolderId${index}`).join(", ");
        const exclusion = filters?.sortExcludedSecretIds?.length
          ? "AND NOT (:idColumn: = ANY(CAST(:excludedSecretIds AS uuid[])))"
          : "";
        const timestampValue = sortFolderIds.length
          ? db.raw(
              `COALESCE(
                MAX(:timestampColumn:) FILTER (WHERE :folderColumn: IN (${sortFolderPlaceholders}) AND :typeColumn: = :sharedType ${exclusion}) OVER (PARTITION BY :keyColumn:),
                MAX(:timestampColumn:) FILTER (WHERE :folderColumn: IN (${sortFolderPlaceholders}) AND :typeColumn: = :personalType ${exclusion}) OVER (PARTITION BY :keyColumn:)
              ) AS "sortValue"`,
              {
                timestampColumn: `${TableName.SecretV2}.${timestampOrderBy}`,
                folderColumn: `${TableName.SecretV2}.folderId`,
                typeColumn: `${TableName.SecretV2}.type`,
                keyColumn: `${TableName.SecretV2}.key`,
                sharedType: SecretType.Shared,
                personalType: SecretType.Personal,
                ...(filters?.sortExcludedSecretIds?.length && {
                  idColumn: `${TableName.SecretV2}.id`,
                  excludedSecretIds: filters.sortExcludedSecretIds
                }),
                ...sortFolderBindings
              }
            )
          : db.raw('NULL AS "sortValue"');
        void query.select(timestampValue);
      } else {
        void query.select(db.raw(`DENSE_RANK() OVER (ORDER BY "${TableName.SecretV2}".key ${sortDirection}) as rank`));
      }

      let secs: Awaited<typeof query>;

      if (timestampOrderBy) {
        const rankedQuery = (tx || db)
          .with("matching", query)
          .with("ranked", (qb) =>
            qb
              .select("matching.*")
              .select(db.raw(`DENSE_RANK() OVER (ORDER BY "sortValue" ${sortDirection} NULLS LAST, "key" ASC) AS rank`))
              .from("matching")
          )
          .select("*")
          .from<Awaited<typeof query>[number]>("ranked")
          .orderBy("sortValue", sortDirection, "last")
          .orderBy("key", OrderByDirection.ASC)
          .orderBy("id", OrderByDirection.ASC)
          .orderBy("metadataCreatedAt", "asc", "first")
          .orderBy("metadataId", "asc", "first")
          .orderBy("tagCreatedAt", "asc", "first")
          .orderBy("tagId", "asc", "first");

        if (filters?.limit) {
          const rankOffset = (filters.offset ?? 0) + 1;
          void rankedQuery.where("rank", ">=", rankOffset).andWhere("rank", "<", rankOffset + filters.limit);
        }
        secs = await rankedQuery;
      } else if (filters?.limit) {
        const rankOffset = (filters?.offset ?? 0) + 1; // ranks start at 1
        secs = await (tx || db)
          .with("w", query)
          .select("*")
          .from<Awaited<typeof query>[number]>("w")
          .where("w.rank", ">=", rankOffset)
          .andWhere("w.rank", "<", rankOffset + filters.limit)
          // a CTE does not carry its inner ordering, so re-state it in full: paging needs the key order, and the
          // join rows need the metadata/tag order the inner query set, which a partial re-sort would scramble
          .orderBy("key", filters.orderDirection ?? OrderByDirection.ASC)
          .orderBy("id", OrderByDirection.ASC)
          .orderBy("metadataCreatedAt", "asc", "first")
          .orderBy("metadataId", "asc", "first")
          .orderBy("tagCreatedAt", "asc", "first")
          .orderBy("tagId", "asc", "first");
      } else {
        secs = await query;
      }

      const data = sqlNestRelationships({
        data: secs,
        key: "id",
        parentMapper: (el) => ({
          _id: el.id,
          ...pickSecretV2Columns(el),
          isHoneyTokenSecret: Boolean(el.honeyTokenId),
          rotationId: el.rotationId,
          isRotatedSecret: Boolean(el.rotationId)
        }),
        childrenMapper: [
          {
            key: "tagId",
            label: "tags" as const,
            mapper: ({ tagId: id, tagColor: color, tagSlug: slug }) => ({
              id,
              color,
              slug,
              name: slug
            })
          },
          {
            key: "metadataId",
            label: "secretMetadata" as const,
            mapper: ({ metadataKey, metadataValue, metadataId, metadataEncryptedValue }) => ({
              id: metadataId,
              key: metadataKey,
              value: metadataValue,
              encryptedValue: metadataEncryptedValue
            })
          }
        ]
      });

      return data;
    } catch (error) {
      throw new DatabaseError({ error, name: "get all secret" });
    }
  };

  const findSharedKeyInFolders = async ({ folderIds, key }: { folderIds: string[]; key: string }) => {
    try {
      const rows = await db
        .replicaNode()(TableName.SecretV2)
        .where(`${TableName.SecretV2}.key`, key)
        .where(`${TableName.SecretV2}.type`, SecretType.Shared)
        .whereIn(`${TableName.SecretV2}.folderId`, folderIds)
        .leftJoin(
          TableName.SecretV2JnTag,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`
        )
        .leftJoin(
          TableName.SecretTag,
          `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`,
          `${TableName.SecretTag}.id`
        )
        .select(db.ref("folderId").withSchema(TableName.SecretV2))
        .select(db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug"));

      const tagSlugsByFolderId = new Map<string, string[]>();
      rows.forEach(({ folderId, tagSlug }) => {
        const tagSlugs = tagSlugsByFolderId.get(folderId) ?? [];
        if (tagSlug) tagSlugs.push(tagSlug);
        tagSlugsByFolderId.set(folderId, tagSlugs);
      });
      return Array.from(tagSlugsByFolderId, ([folderId, tagSlugs]) => ({ folderId, tagSlugs }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find shared secret key in folders" });
    }
  };

  const findBySecretKeys = async (
    folderId: string,
    query: Array<{ key: string; type: SecretType.Shared } | { key: string; type: SecretType.Personal; userId: string }>,
    tx?: Knex
  ) => {
    if (!query.length) return [];
    try {
      const secrets = await (tx || db.replicaNode())(TableName.SecretV2)
        .where({ folderId })

        .where((bd) => {
          query.forEach((el) => {
            if (el.type === SecretType.Personal && !el.userId) {
              throw new BadRequestError({ message: "Missing personal user id" });
            }
            void bd.orWhere({
              [`${TableName.SecretV2}.key` as "key"]: el.key,
              [`${TableName.SecretV2}.type` as "type"]: el.type,
              [`${TableName.SecretV2}.userId` as "userId"]: el.type === SecretType.Personal ? el.userId : null
            });
          });
        })
        .leftJoin(
          TableName.SecretRotationV2SecretMapping,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretRotationV2SecretMapping}.secretId`
        )
        .leftJoin(
          TableName.HoneyTokenSecretMapping,
          `${TableName.SecretV2}.id`,
          `${TableName.HoneyTokenSecretMapping}.secretId`
        )

        .leftJoin(
          TableName.SecretV2JnTag,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`
        )
        .leftJoin(
          TableName.SecretTag,
          `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`,
          `${TableName.SecretTag}.id`
        )
        .leftJoin(TableName.ResourceMetadata, `${TableName.SecretV2}.id`, `${TableName.ResourceMetadata}.secretId`)
        .select(db.ref("id").withSchema(TableName.SecretTag).as("tagId"))
        .select(db.ref("color").withSchema(TableName.SecretTag).as("tagColor"))
        .select(db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug"))
        .select(
          db.ref("id").withSchema(TableName.ResourceMetadata).as("metadataId"),
          db.ref("key").withSchema(TableName.ResourceMetadata).as("metadataKey"),
          db.ref("value").withSchema(TableName.ResourceMetadata).as("metadataValue"),
          db.ref("encryptedValue").withSchema(TableName.ResourceMetadata).as("metadataEncryptedValue")
        )
        .select(selectAllTableCols(TableName.SecretV2))
        .select(db.ref("rotationId").withSchema(TableName.SecretRotationV2SecretMapping))
        .select(db.ref("honeyTokenId").withSchema(TableName.HoneyTokenSecretMapping).as("honeyTokenId"));

      const docs = sqlNestRelationships({
        data: secrets,
        key: "id",
        parentMapper: (secret) => ({
          ...secret,
          isHoneyTokenSecret: Boolean(secret.honeyTokenId),
          isRotatedSecret: Boolean(secret.rotationId)
        }),
        childrenMapper: [
          {
            key: "tagId",
            label: "tags" as const,
            mapper: ({ tagId: id, tagColor: color, tagSlug: slug }) => ({
              id,
              color,
              slug,
              name: slug
            })
          },
          {
            key: "metadataId",
            label: "secretMetadata" as const,
            mapper: ({ metadataKey, metadataValue, metadataId, metadataEncryptedValue }) => ({
              id: metadataId,
              key: metadataKey,
              value: metadataValue,
              encryptedValue: metadataEncryptedValue
            })
          }
        ]
      });

      return docs;
    } catch (error) {
      throw new DatabaseError({ error, name: "find by secret keys" });
    }
  };

  const updateSecretReferenceSecretKey = async (
    projectId: string,
    envSlug: string,
    secretPath: string,
    oldSecretKey: string,
    newSecretKey: string,
    tx?: Knex
  ) => {
    try {
      const updatedCount = await (tx || db)(TableName.SecretReferenceV2)
        .whereIn("secretId", (qb) => {
          void qb
            .select(`${TableName.SecretV2}.id`)
            .from(TableName.SecretV2)
            .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
            .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
            .where(`${TableName.Environment}.projectId`, projectId)
            .whereNull(`${TableName.Environment}.deleteAfter`);
        })
        .where({
          environment: envSlug,
          secretPath,
          secretKey: oldSecretKey
        })
        .update({ secretKey: newSecretKey });

      return updatedCount;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateSecretReferenceSecretKey" });
    }
  };

  // The pairs travel as two array parameters rather than one condition each, because a single secret value can hold
  // more references than Postgres accepts bind parameters (65,535).
  const findTagsByFolderKeys = async (locations: { folderId: string; key: string }[], tx?: Knex) => {
    if (!locations.length) return [];
    try {
      const docs = await (tx || db.replicaNode())(TableName.SecretV2)
        .whereRaw(`(??, ??) IN (SELECT * FROM unnest(?::uuid[], ?::text[]))`, [
          `${TableName.SecretV2}.folderId`,
          `${TableName.SecretV2}.key`,
          locations.map(({ folderId }) => folderId),
          locations.map(({ key }) => key)
        ])
        .leftJoin(
          TableName.SecretV2JnTag,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`
        )
        .leftJoin(
          TableName.SecretTag,
          `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`,
          `${TableName.SecretTag}.id`
        )
        .select(
          db.ref("id").withSchema(TableName.SecretV2),
          db.ref("folderId").withSchema(TableName.SecretV2),
          db.ref("key").withSchema(TableName.SecretV2),
          db.ref("id").withSchema(TableName.SecretTag).as("tagId"),
          db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug")
        );

      return sqlNestRelationships({
        data: docs,
        key: "id",
        parentMapper: ({ id, folderId, key }) => ({ id, folderId, key }),
        childrenMapper: [
          {
            key: "tagId",
            label: "tags" as const,
            mapper: ({ tagSlug: slug }) => ({ slug })
          }
        ]
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "FindTagsByFolderKeys" });
    }
  };

  const upsertSecretReferences = async (
    data: {
      secretId: string;
      references: Array<{ environment: string; secretPath: string; secretKey: string; targetProjectSlug?: string }>;
    }[] = [],
    tx?: Knex
  ) => {
    try {
      if (!data.length) return;

      await (tx || db)(TableName.SecretReferenceV2)
        .whereIn(
          "secretId",
          data.map(({ secretId }) => secretId)
        )
        .delete();
      const newSecretReferences = data
        .filter(({ references }) => references.length)
        .flatMap(({ secretId, references }) =>
          references.map(({ environment, secretPath, secretKey, targetProjectSlug }) => ({
            secretPath,
            secretId,
            environment,
            secretKey,
            ...(targetProjectSlug ? { targetProjectSlug } : {})
          }))
        );
      if (!newSecretReferences.length) return;
      const secretReferences = await (tx || db).batchInsert(TableName.SecretReferenceV2, newSecretReferences);
      return secretReferences;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpsertSecretReference" });
    }
  };

  const findReferencedSecretReferences = async (projectId: string, envSlug: string, secretPath: string, tx?: Knex) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.SecretReferenceV2)
        .where({
          secretPath,
          environment: envSlug
        })
        .join(TableName.SecretV2, `${TableName.SecretV2}.id`, `${TableName.SecretReferenceV2}.secretId`)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where("projectId", projectId)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .select(selectAllTableCols(TableName.SecretReferenceV2))
        .select("folderId");

      return docs;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindReferencedSecretReferences" });
    }
  };

  const findSecretReferencesByProjectId = async (projectId: string, tx?: Knex) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.SecretReferenceV2)
        .whereNull(`${TableName.SecretReferenceV2}.targetProjectSlug`)
        .join(TableName.SecretV2, `${TableName.SecretV2}.id`, `${TableName.SecretReferenceV2}.secretId`)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where("projectId", projectId)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .select(selectAllTableCols(TableName.SecretReferenceV2))
        .select("folderId")
        .select(db.ref("userId").withSchema(TableName.SecretV2));

      return docs;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretReferencesByProjectId" });
    }
  };

  const findReferencedSecretReferencesBySecretKey = async (
    projectId: string,
    envSlug: string,
    secretPath: string,
    secretKey: string,
    tx?: Knex
  ) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.SecretReferenceV2)
        .where({
          secretPath,
          environment: envSlug,
          secretKey
        })
        .join(TableName.SecretV2, `${TableName.SecretV2}.id`, `${TableName.SecretReferenceV2}.secretId`)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where({
          [`${TableName.SecretFolder}.isReserved` as "isReserved"]: false
        })
        .where("projectId", projectId)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .select(selectAllTableCols(TableName.SecretReferenceV2))
        .select("folderId");

      return docs;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindReferencedSecretReferencesBySecretKey" });
    }
  };

  const findCrossProjectSecretReferencesByTargetSecretKey = async (
    targetProjectSlug: string,
    envSlug: string,
    secretPath: string,
    secretKey: string,
    orgId: string,
    tx?: Knex
  ) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.SecretReferenceV2)
        .where({
          [`${TableName.SecretReferenceV2}.secretPath` as "secretPath"]: secretPath,
          [`${TableName.SecretReferenceV2}.environment` as "environment"]: envSlug,
          [`${TableName.SecretReferenceV2}.secretKey` as "secretKey"]: secretKey,
          [`${TableName.SecretReferenceV2}.targetProjectSlug` as "targetProjectSlug"]: targetProjectSlug
        })
        .join(TableName.SecretV2, `${TableName.SecretV2}.id`, `${TableName.SecretReferenceV2}.secretId`)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
        .where({
          [`${TableName.SecretFolder}.isReserved` as "isReserved"]: false,
          [`${TableName.Project}.orgId` as "orgId"]: orgId
        })
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .select(
          selectAllTableCols(TableName.SecretReferenceV2),
          db.ref("folderId").withSchema(TableName.SecretV2),
          db.ref("key").withSchema(TableName.SecretV2).as("secretVKey"),
          db.ref("projectId").withSchema(TableName.Environment).as("referencingProjectId")
        );

      return docs;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindCrossProjectSecretReferencesByTargetSecretKey" });
    }
  };

  const findCrossProjectSecretReferencesByTargetFolder = async (
    targetProjectSlug: string,
    envSlug: string,
    secretPath: string,
    orgId: string,
    tx?: Knex
  ) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.SecretReferenceV2)
        .where({
          [`${TableName.SecretReferenceV2}.secretPath` as "secretPath"]: secretPath,
          [`${TableName.SecretReferenceV2}.environment` as "environment"]: envSlug,
          [`${TableName.SecretReferenceV2}.targetProjectSlug` as "targetProjectSlug"]: targetProjectSlug
        })
        .join(TableName.SecretV2, `${TableName.SecretV2}.id`, `${TableName.SecretReferenceV2}.secretId`)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
        .where({
          [`${TableName.SecretFolder}.isReserved` as "isReserved"]: false,
          [`${TableName.Project}.orgId` as "orgId"]: orgId
        })
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .select(
          db.ref("folderId").withSchema(TableName.SecretV2),
          db.ref("projectId").withSchema(TableName.Environment).as("referencingProjectId"),
          db.ref("orgId").withSchema(TableName.Project).as("referencingOrgId")
        );

      return docs;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindCrossProjectSecretReferencesByTargetFolder" });
    }
  };

  const updateSecretReferenceEnvAndPath = async (
    projectId: string,
    oldEnvSlug: string,
    oldSecretPath: string,
    secretKey: string,
    newEnvSlug: string,
    newSecretPath: string,
    tx?: Knex
  ) => {
    try {
      const updatedCount = await (tx || db)(TableName.SecretReferenceV2)
        .whereIn("secretId", (qb) => {
          void qb
            .select(`${TableName.SecretV2}.id`)
            .from(TableName.SecretV2)
            .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
            .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
            .where(`${TableName.Environment}.projectId`, projectId)
            .whereNull(`${TableName.Environment}.deleteAfter`);
        })
        .where({
          environment: oldEnvSlug,
          secretPath: oldSecretPath,
          secretKey
        })
        .update({ environment: newEnvSlug, secretPath: newSecretPath });

      return updatedCount;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateSecretReferenceEnvAndPath" });
    }
  };

  // special query to backfill secret value
  const findAllProjectSecretValues = async (projectId: string, tx?: Knex) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.SecretV2)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where("projectId", projectId)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        // not empty
        .whereNotNull("encryptedValue")
        .select("encryptedValue", `${TableName.SecretV2}.id` as "id");
      return docs;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindAllProjectSecretValues" });
    }
  };

  // Walks a folder in (key, id) order so a backfill visits every row exactly once, over the existing
  // (folderId, key) index. Ordering on the pair matters: the unique index on (key, folderId) is
  // partial on type = 'shared', so a personal override shares a key with the shared secret beside it
  // and a key-only cursor would step over one of them.
  const findSecretsInFolderAfter = async (
    folderId: string,
    after: { key: string; id: string },
    limit: number,
    tx?: Knex
  ) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.SecretV2)
        .where(`${TableName.SecretV2}.folderId`, folderId)
        .whereRaw(`("${TableName.SecretV2}"."key", "${TableName.SecretV2}"."id"::text) > (?, ?)`, [after.key, after.id])
        .orderBy([
          { column: `${TableName.SecretV2}.key`, order: "asc" },
          { column: `${TableName.SecretV2}.id`, order: "asc" }
        ])
        .limit(limit)
        .select(
          db.ref("id").withSchema(TableName.SecretV2),
          db.ref("key").withSchema(TableName.SecretV2),
          db.ref("encryptedValue").withSchema(TableName.SecretV2),
          db.ref("secretValueBlindIndex").withSchema(TableName.SecretV2),
          db.ref("secretValueOrgBlindIndex").withSchema(TableName.SecretV2)
        );

      return docs as Pick<
        TSecretsV2,
        "id" | "key" | "encryptedValue" | "secretValueBlindIndex" | "secretValueOrgBlindIndex"
      >[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretsInFolderAfter" });
    }
  };

  const batchSetBlindIndexes = async (
    updates: {
      id: string;
      encryptedValue: Buffer;
      secretValueBlindIndex: string;
      secretValueOrgBlindIndex: string;
    }[],
    tx?: Knex
  ) => {
    if (updates.length === 0) return;

    try {
      const bindings: (string | Buffer)[] = [];
      const valuePlaceholders = updates.map(
        ({ id, encryptedValue, secretValueBlindIndex, secretValueOrgBlindIndex }) => {
          bindings.push(id, encryptedValue, secretValueBlindIndex, secretValueOrgBlindIndex);
          return "(CAST(? AS uuid), CAST(? AS bytea), ?, CAST(? AS varchar))";
        }
      );

      // The digests were computed from the ciphertext read earlier, so a row whose value has changed
      // since (eg written by an older replica mid-deploy, which leaves the org digest null) is skipped
      // rather than given digests for its previous value.
      const query = `
        UPDATE ${TableName.SecretV2}
        SET "secretValueBlindIndex" = v.blind_index,
            "secretValueOrgBlindIndex" = v.org_blind_index
        FROM (VALUES ${valuePlaceholders.join(", ")}) AS v(id, encrypted_value, blind_index, org_blind_index)
        WHERE ${TableName.SecretV2}.id = v.id
          AND ${TableName.SecretV2}."encryptedValue" = v.encrypted_value
          AND (${TableName.SecretV2}."secretValueBlindIndex" IS NULL
               OR ${TableName.SecretV2}."secretValueOrgBlindIndex" IS NULL)
      `;

      await (tx || db).raw(query, bindings);
    } catch (error) {
      throw new DatabaseError({ error, name: "BatchSetBlindIndexes" });
    }
  };

  const findOneWithTags = async (filter: Partial<TSecretsV2>, tx?: Knex) => {
    try {
      const rawDocs = await (tx || db.replicaNode())(TableName.SecretV2)
        .where(filter)
        .leftJoin(
          TableName.SecretV2JnTag,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`
        )
        .leftJoin(
          TableName.SecretTag,
          `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`,
          `${TableName.SecretTag}.id`
        )

        .leftJoin(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .leftJoin(TableName.Environment, function joinActiveEnvForFolder() {
          this.on(`${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`).andOnNull(
            `${TableName.Environment}.deleteAfter`
          );
        })
        .leftJoin(TableName.ResourceMetadata, `${TableName.SecretV2}.id`, `${TableName.ResourceMetadata}.secretId`)
        .leftJoin(
          TableName.SecretRotationV2SecretMapping,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretRotationV2SecretMapping}.secretId`
        )
        .select(selectAllTableCols(TableName.SecretV2))
        .select(db.ref("id").withSchema(TableName.SecretTag).as("tagId"))
        .select(db.ref("color").withSchema(TableName.SecretTag).as("tagColor"))
        .select(db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug"))
        .select(
          db.ref("id").withSchema(TableName.ResourceMetadata).as("metadataId"),
          db.ref("key").withSchema(TableName.ResourceMetadata).as("metadataKey"),
          db.ref("value").withSchema(TableName.ResourceMetadata).as("metadataValue"),
          db.ref("encryptedValue").withSchema(TableName.ResourceMetadata).as("metadataEncryptedValue")
        )
        .select(db.ref("projectId").withSchema(TableName.Environment).as("projectId"))
        .select(db.ref("rotationId").withSchema(TableName.SecretRotationV2SecretMapping));

      const docs = sqlNestRelationships({
        data: rawDocs,
        key: "id",
        parentMapper: (el) => ({
          _id: el.id,
          projectId: el.projectId,
          ...SecretsV2Schema.parse(el),
          isRotatedSecret: Boolean(el.rotationId),
          rotationId: el.rotationId
        }),
        childrenMapper: [
          {
            key: "tagId",
            label: "tags" as const,
            mapper: ({ tagId: id, tagColor: color, tagSlug: slug }) => ({
              id,
              color,
              slug,
              name: slug
            })
          },
          {
            key: "metadataId",
            label: "secretMetadata" as const,
            mapper: ({ metadataKey, metadataValue, metadataEncryptedValue, metadataId }) => ({
              id: metadataId,
              key: metadataKey,
              value: metadataValue,
              encryptedValue: metadataEncryptedValue
            })
          }
        ]
      });
      return docs?.[0];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOneWIthTags" });
    }
  };

  const findSecretsWithReminderRecipients = async (ids: string[], limit: number, tx?: Knex) => {
    try {
      // Create a subquery to get limited secret IDs
      const limitedSecretIds = (tx || db.replicaNode())(TableName.SecretV2)
        .whereIn(`${TableName.SecretV2}.id`, ids)
        .limit(limit)
        .select("id");

      // Join with all recipients for the limited secrets
      const docs = await (tx || db.replicaNode())(TableName.SecretV2)
        .whereIn(`${TableName.SecretV2}.id`, limitedSecretIds)
        .leftJoin(TableName.Reminder, `${TableName.SecretV2}.id`, `${TableName.Reminder}.secretId`)
        .leftJoin(TableName.ReminderRecipient, `${TableName.Reminder}.id`, `${TableName.ReminderRecipient}.reminderId`)
        .select(selectAllTableCols(TableName.SecretV2))
        .select(db.ref("userId").withSchema(TableName.ReminderRecipient).as("reminderRecipientUserId"));

      const data = sqlNestRelationships({
        data: docs,
        key: "id",
        parentMapper: (el) => ({
          _id: el.id,
          ...SecretsV2Schema.parse(el)
        }),
        childrenMapper: [
          {
            key: "reminderRecipientUserId",
            label: "recipients" as const,
            mapper: ({ reminderRecipientUserId }) => reminderRecipientUserId
          }
        ]
      });

      return data;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretsWithReminderRecipients" });
    }
  };

  const findSecretsWithReminderRecipientsOld = async (ids: string[], limit: number, tx?: Knex) => {
    try {
      // Create a subquery to get limited secret IDs
      const limitedSecretIds = (tx || db.replicaNode())(TableName.SecretV2)
        .whereIn(`${TableName.SecretV2}.id`, ids)
        .limit(limit)
        .select("id");

      // Join with all recipients for the limited secrets
      const docs = await (tx || db.replicaNode())(TableName.SecretV2)
        .whereIn(`${TableName.SecretV2}.id`, limitedSecretIds)
        .leftJoin(TableName.Reminder, `${TableName.SecretV2}.id`, `${TableName.Reminder}.secretId`)
        .leftJoin(
          TableName.SecretReminderRecipients,
          `${TableName.SecretV2}.id`,
          `${TableName.SecretReminderRecipients}.secretId`
        )
        .select(selectAllTableCols(TableName.SecretV2))
        .select(db.ref("userId").withSchema(TableName.SecretReminderRecipients).as("reminderRecipientUserId"));

      const data = sqlNestRelationships({
        data: docs,
        key: "id",
        parentMapper: (el) => ({
          _id: el.id,
          ...SecretsV2Schema.parse(el)
        }),
        childrenMapper: [
          {
            key: "reminderRecipientUserId",
            label: "recipients" as const,
            mapper: ({ reminderRecipientUserId }) => reminderRecipientUserId
          }
        ]
      });

      return data;
    } catch (error) {
      throw new DatabaseError({ error, name: "findSecretsWithReminderRecipientsOld" });
    }
  };

  const findStaleByProject = async (
    projectId: string,
    staleBeforeDate: Date,
    pagination?: { offset: number; limit: number },
    tx?: Knex
  ) => {
    try {
      const result = await (tx || db.replicaNode())(TableName.SecretV2)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where(`${TableName.Environment}.projectId`, projectId)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .whereNull(`${TableName.SecretV2}.userId`)
        .where(`${TableName.SecretV2}.updatedAt`, "<", staleBeforeDate)
        .select(
          `${TableName.SecretV2}.key`,
          `${TableName.SecretV2}.updatedAt`,
          `${TableName.SecretV2}.folderId`,
          `${TableName.Environment}.slug as environment`
        )
        .orderBy(`${TableName.SecretV2}.updatedAt`, "asc")
        .offset(pagination?.offset ?? 0)
        .limit(pagination?.limit ?? 50);

      return result as { key: string; updatedAt: Date; folderId: string; environment: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "findStaleByProject" });
    }
  };

  const findSecretsWithMatchingValue = async (
    {
      orgId,
      secretValueDigest,
      limit
    }: {
      orgId: string;
      secretValueDigest: string;
      limit: number;
    },
    tx?: Knex
  ) => {
    try {
      const query = (tx || db.replicaNode())(TableName.SecretV2)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .where(`${TableName.Project}.type`, ProjectType.SecretManager)
        .where(`${TableName.SecretV2}.secretValueOrgBlindIndex`, secretValueDigest)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .whereNull(`${TableName.SecretV2}.userId`)
        .select(
          db.ref("id").withSchema(TableName.SecretV2),
          db.ref("key").withSchema(TableName.SecretV2),
          db.ref("folderId").withSchema(TableName.SecretV2),
          db.ref("slug").withSchema(TableName.Environment).as("environment"),
          db.ref("name").withSchema(TableName.Environment).as("environmentName"),
          db.ref("id").withSchema(TableName.Project).as("projectId"),
          db.ref("name").withSchema(TableName.Project).as("projectName")
        );

      return await query.limit(limit);
    } catch (error) {
      throw new DatabaseError({ error, name: "findSecretsWithMatchingValue" });
    }
  };

  // The org-wide sibling of findDuplicatedSecretValues. Groups on the org-scoped digest, which is
  // the only one that can match across projects, and carries the owning project on every row so the
  // caller can say where each copy lives.
  const findDuplicatedSecretValuesInOrg = async (orgId: string, tx?: Knex) => {
    try {
      const scoped = (qb: Knex.QueryBuilder) =>
        qb
          .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
          .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
          .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
          .where(`${TableName.Project}.orgId`, orgId)
          .where(`${TableName.Project}.type`, ProjectType.SecretManager)
          .whereNull(`${TableName.Project}.deleteAfter`)
          .whereNull(`${TableName.Environment}.deleteAfter`)
          .whereNull(`${TableName.SecretV2}.userId`)
          .whereNotNull(`${TableName.SecretV2}.secretValueOrgBlindIndex`);

      const duplicateDigests = scoped((tx || db.replicaNode())(TableName.SecretV2))
        .groupBy(`${TableName.SecretV2}.secretValueOrgBlindIndex`)
        .having(db.raw("count(*) > 1"))
        .select(`${TableName.SecretV2}.secretValueOrgBlindIndex`);

      const rows = (await scoped((tx || db.replicaNode())(TableName.SecretV2))
        .whereIn(`${TableName.SecretV2}.secretValueOrgBlindIndex`, duplicateDigests)
        .select(
          `${TableName.SecretV2}.key`,
          `${TableName.SecretV2}.folderId`,
          `${TableName.SecretV2}.encryptedValue`,
          `${TableName.SecretV2}.secretValueOrgBlindIndex`,
          `${TableName.Environment}.slug as environment`,
          `${TableName.Environment}.name as environmentName`,
          `${TableName.Project}.id as projectId`,
          `${TableName.Project}.name as projectName`
        )
        .orderBy(`${TableName.SecretV2}.secretValueOrgBlindIndex`)) as {
        key: string;
        folderId: string;
        encryptedValue: Buffer | null;
        secretValueOrgBlindIndex: string;
        environment: string;
        environmentName: string;
        projectId: string;
        projectName: string;
      }[];

      type TOrgDuplicateSecret = Omit<(typeof rows)[number], "secretValueOrgBlindIndex">;
      const groups: { secrets: TOrgDuplicateSecret[] }[] = [];
      let currentDigest: string | null = null;
      let currentGroup: TOrgDuplicateSecret[] = [];

      for (const { secretValueOrgBlindIndex, ...secret } of rows) {
        if (secretValueOrgBlindIndex !== currentDigest) {
          if (currentGroup.length > 0) groups.push({ secrets: currentGroup });
          currentDigest = secretValueOrgBlindIndex;
          currentGroup = [];
        }
        currentGroup.push(secret);
      }
      if (currentGroup.length > 0) groups.push({ secrets: currentGroup });

      return groups;
    } catch (error) {
      throw new DatabaseError({ error, name: "findDuplicatedSecretValuesInOrg" });
    }
  };

  const findDuplicatedSecretValues = async (projectId: string, tx?: Knex) => {
    try {
      const duplicateBlindIndexes = (tx || db.replicaNode())(TableName.SecretV2)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where(`${TableName.Environment}.projectId`, projectId)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .whereNull(`${TableName.SecretV2}.userId`)
        .whereNotNull(`${TableName.SecretV2}.secretValueBlindIndex`)
        .groupBy(`${TableName.SecretV2}.secretValueBlindIndex`)
        .having(db.raw("count(*) > 1"))
        .select(`${TableName.SecretV2}.secretValueBlindIndex`)
        .orderBy(`${TableName.SecretV2}.secretValueBlindIndex`);

      const rows = await (tx || db.replicaNode())(TableName.SecretV2)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where(`${TableName.Environment}.projectId`, projectId)
        .whereIn(`${TableName.SecretV2}.secretValueBlindIndex`, duplicateBlindIndexes)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .whereNull(`${TableName.SecretV2}.userId`)
        .select(
          `${TableName.SecretV2}.key`,
          `${TableName.SecretV2}.folderId`,
          `${TableName.SecretV2}.encryptedValue`,
          `${TableName.SecretV2}.secretValueBlindIndex`,
          `${TableName.Environment}.slug as environment`,
          `${TableName.Environment}.name as environmentName`
        )
        .orderBy(`${TableName.SecretV2}.secretValueBlindIndex`);

      const groups: {
        secrets: {
          key: string;
          environment: string;
          environmentName: string;
          folderId: string;
          encryptedValue: Buffer | null;
        }[];
      }[] = [];
      let currentIndex: string | null = null;
      let currentGroup: {
        key: string;
        environment: string;
        environmentName: string;
        folderId: string;
        encryptedValue: Buffer | null;
      }[] = [];

      for (const row of rows as {
        key: string;
        folderId: string;
        encryptedValue: Buffer | null;
        secretValueBlindIndex: string;
        environment: string;
        environmentName: string;
      }[]) {
        if (row.secretValueBlindIndex !== currentIndex) {
          if (currentGroup.length > 0) {
            groups.push({ secrets: currentGroup });
          }
          currentIndex = row.secretValueBlindIndex;
          currentGroup = [];
        }
        currentGroup.push({
          key: row.key,
          environment: row.environment,
          environmentName: row.environmentName,
          folderId: row.folderId,
          encryptedValue: row.encryptedValue
        });
      }
      if (currentGroup.length > 0) {
        groups.push({ secrets: currentGroup });
      }

      return groups;
    } catch (error) {
      throw new DatabaseError({ error, name: "findDuplicatedSecretValues" });
    }
  };

  const findValueValidationCandidatesByProject = async (projectId: string, tx?: Knex) => {
    try {
      const result = await (tx || db.replicaNode())(TableName.SecretV2)
        .leftJoin(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .leftJoin(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where(`${TableName.Environment}.projectId`, projectId)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .whereNull(`${TableName.SecretV2}.userId`)
        .whereNotNull(`${TableName.SecretV2}.encryptedValue`)
        .select(`${TableName.SecretV2}.key`, `${TableName.SecretV2}.folderId`, `${TableName.SecretV2}.encryptedValue`);

      return result as { key: string; folderId: string; encryptedValue: Buffer }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "findValueValidationCandidatesByProject" });
    }
  };

  const findExistingSecretsWithMatchingValues = async (
    projectId: string,
    blindIndexes: string[],
    excludeSecretIds?: string[],
    envId?: string,
    tx?: Knex
  ) => {
    try {
      if (!blindIndexes.length) return [];

      let query = (tx || db)(TableName.SecretV2)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where(`${TableName.Environment}.projectId`, projectId)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .whereNull(`${TableName.SecretV2}.userId`)
        .whereIn(`${TableName.SecretV2}.secretValueBlindIndex`, blindIndexes)
        .select(
          db.ref("id").withSchema(TableName.SecretV2),
          db.ref("key").withSchema(TableName.SecretV2),
          db.ref("folderId").withSchema(TableName.SecretV2),
          db.ref("secretValueBlindIndex").withSchema(TableName.SecretV2),
          db.ref("slug").withSchema(TableName.Environment).as("environment")
        );

      if (envId) {
        query = query.where(`${TableName.Environment}.id`, envId);
      }

      if (excludeSecretIds?.length) {
        query = query.whereNotIn(`${TableName.SecretV2}.id`, excludeSecretIds);
      }

      return await query;
    } catch (error) {
      throw new DatabaseError({ error, name: "findExistingSecretsWithMatchingValues" });
    }
  };

  const countStaleByProject = async (projectId: string, staleBeforeDate: Date, tx?: Knex) => {
    try {
      const result = await (tx || db.replicaNode())(TableName.SecretV2)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where(`${TableName.Environment}.projectId`, projectId)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .whereNull(`${TableName.SecretV2}.userId`)
        .where(`${TableName.SecretV2}.updatedAt`, "<", staleBeforeDate)
        .count("* as count")
        .first();

      return Number((result as { count?: string | number })?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "countStaleByProject" });
    }
  };

  const countByProject = async (projectId: string, tx?: Knex) => {
    try {
      const result = await (tx || db.replicaNode())(TableName.SecretV2)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where(`${TableName.Environment}.projectId`, projectId)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        // mirror the dashboard count (countByFolderIds): exclude personal/override secrets,
        // include honey-token + rotation backing secrets, count records (not distinct keys)
        .whereNull(`${TableName.SecretV2}.userId`)
        .count("* as count")
        .first();

      return Number((result as { count?: string | number })?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "countByProject" });
    }
  };

  return {
    ...secretOrm,
    update,
    bulkUpdate,
    bulkUpdateById,
    deleteMany,
    bulkUpdateNoVersionIncrement,
    getSecretTags,
    findOneWithTags,
    findByFolderId,
    findByFolderIds,
    findFolderIdsWithSecrets,
    findExistingIds,
    findMetadataByFolderIds,
    findSharedKeysWithTags,
    findBySecretKeys,
    findSharedKeyInFolders,
    upsertSecretReferences,
    findTagsByFolderKeys,
    findReferencedSecretReferences,
    findSecretReferencesByProjectId,
    findAllProjectSecretValues,
    findSecretsInFolderAfter,
    batchSetBlindIndexes,
    countByFolderIds,
    sumSecretBytesInFolder,
    countKeysNotInFolder,
    findStaleByProject,
    countStaleByProject,
    countByProject,
    findValueValidationCandidatesByProject,
    findDuplicatedSecretValues,
    findDuplicatedSecretValuesInOrg,
    findSecretsWithMatchingValue,
    findExistingSecretsWithMatchingValues,
    findOne,
    find,
    invalidateSecretCacheByProjectId,
    findSecretsWithReminderRecipients,
    findSecretsWithReminderRecipientsOld,
    findReferencedSecretReferencesBySecretKey,
    findCrossProjectSecretReferencesByTargetSecretKey,
    findCrossProjectSecretReferencesByTargetFolder,
    updateSecretReferenceSecretKey,
    updateSecretReferenceEnvAndPath
  };
};
