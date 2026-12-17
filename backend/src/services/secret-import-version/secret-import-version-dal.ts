import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { SecretType, SecretVersionsV2Schema, TableName, TSecretImportVersionsInsert } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";
import { ormify, selectAllTableCols, sqlNestRelationships } from "@app/lib/knex";

export type TSecretImportVersionDALFactory = ReturnType<typeof secretImportVersionDALFactory>;

const UPSERT_CHUNK_SIZE = 500;
const SECRET_ID_CHUNK_SIZE = 1000;

export const secretImportVersionDALFactory = (db: TDbClient) => {
  const secretImportVersionOrm = ormify(db, TableName.SecretImportVersion);

  const findPinsByImportFolderId = async (folderId: string, tx?: Knex) => {
    try {
      const pins = await (tx || db.replicaNode())(TableName.SecretImportVersion)
        .join(TableName.SecretImport, `${TableName.SecretImport}.id`, `${TableName.SecretImportVersion}.secretImportId`)
        .join(
          TableName.SecretVersionV2,
          `${TableName.SecretVersionV2}.id`,
          `${TableName.SecretImportVersion}.secretVersionId`
        )
        .where(`${TableName.SecretImport}.folderId`, folderId)
        .select(
          db.ref("secretId").withSchema(TableName.SecretImportVersion),
          db.ref("secretVersionId").withSchema(TableName.SecretImportVersion),
          db.ref("version").withSchema(TableName.SecretVersionV2)
        );
      return pins;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find pins by import folder id" });
    }
  };

  const upsertNewerPins = async (pins: TSecretImportVersionsInsert[], tx: Knex) => {
    try {
      let changedCount = 0;
      for (const chunk of chunkArray(pins, UPSERT_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const changed = await tx(TableName.SecretImportVersion)
          .insert(chunk)
          .onConflict(["secretId", "secretImportId"])
          .merge(["secretVersionId"])
          .whereRaw(
            `(SELECT "version" FROM ?? WHERE "id" = ??."secretVersionId") < (SELECT "version" FROM ?? WHERE "id" = EXCLUDED."secretVersionId")`,
            [TableName.SecretVersionV2, TableName.SecretImportVersion, TableName.SecretVersionV2]
          )
          .returning("id");
        changedCount += changed.length;
      }
      return changedCount;
    } catch (error) {
      throw new DatabaseError({ error, name: "Upsert newer pins" });
    }
  };

  const latestSharedVersions = (tx: Knex, sourceFolderId: string, secretIds: string[]) =>
    tx(TableName.SecretVersionV2)
      .where("folderId", sourceFolderId)
      .where("type", SecretType.Shared)
      .whereIn("secretId", secretIds)
      .distinctOn("secretId")
      .orderBy([
        { column: "secretId", order: "asc" },
        { column: "version", order: "desc" }
      ])
      .select("id", "secretId", "version");

  const pinLatestVersionsToDirectImports = async (
    {
      sourceFolderId,
      importEnv,
      importPath,
      secretImportIds,
      secretIds
    }: {
      sourceFolderId: string;
      importEnv: string;
      importPath: string;
      secretImportIds: string[];
      secretIds: string[];
    },
    tx: Knex
  ) => {
    try {
      const lockedDirectImports = tx(TableName.SecretImport)
        .whereIn("id", secretImportIds)
        .where({ importEnv, importPath, isPinned: true })
        .select("id");
      const changedImportIds = new Set<string>();
      for (const secretIdChunk of chunkArray(secretIds, SECRET_ID_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const result = await tx.raw<{ rows: { secretImportId: string }[] }>(
          `
          INSERT INTO ?? ("secretImportId", "secretVersionId", "secretId")
          SELECT pinned_import."id", latest."id", latest."secretId"
          FROM (?) AS pinned_import
          CROSS JOIN (?) AS latest
          ON CONFLICT ("secretId", "secretImportId") DO UPDATE
            SET "secretVersionId" = EXCLUDED."secretVersionId"
            WHERE (SELECT "version" FROM ?? WHERE "id" = ??."secretVersionId")
              < (SELECT "version" FROM ?? WHERE "id" = EXCLUDED."secretVersionId")
          RETURNING "secretImportId"
          `,
          [
            TableName.SecretImportVersion,
            lockedDirectImports,
            latestSharedVersions(tx, sourceFolderId, secretIdChunk),
            TableName.SecretVersionV2,
            TableName.SecretImportVersion,
            TableName.SecretVersionV2
          ]
        );
        result.rows.forEach(({ secretImportId }) => changedImportIds.add(secretImportId));
      }
      return Array.from(changedImportIds);
    } catch (error) {
      throw new DatabaseError({ error, name: "Pin latest versions to direct imports" });
    }
  };

  const moveNewerPinsBySecretIds = async (
    { sourceFolderId, secretIds }: { sourceFolderId: string; secretIds: string[] },
    tx: Knex
  ) => {
    try {
      const secretImportIds = new Set<string>();
      for (const secretIdChunk of chunkArray(secretIds, SECRET_ID_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const movedPins = (await tx(TableName.SecretImportVersion)
          .update({ secretVersionId: tx.ref("latest.id") as unknown as string })
          .updateFrom(latestSharedVersions(tx, sourceFolderId, secretIdChunk).as("latest"))
          .where(`${TableName.SecretImportVersion}.secretId`, tx.ref("latest.secretId"))
          .where(
            "latest.version",
            ">",
            tx(TableName.SecretVersionV2)
              .select("version")
              .where("id", tx.ref("secretVersionId").withSchema(TableName.SecretImportVersion))
          )
          .returning(`${TableName.SecretImportVersion}.secretImportId`)) as { secretImportId: string }[];
        movedPins.forEach(({ secretImportId }) => secretImportIds.add(secretImportId));
      }
      return Array.from(secretImportIds);
    } catch (error) {
      throw new DatabaseError({ error, name: "Move newer pins by secret ids" });
    }
  };

  const deletePinsBySecretIds = async (secretIds: string[], tx: Knex) => {
    try {
      const secretImportIds = new Set<string>();
      for (const secretIdChunk of chunkArray(secretIds, SECRET_ID_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const deletedPins = await tx(TableName.SecretImportVersion)
          .whereIn("secretId", secretIdChunk)
          .delete()
          .returning("secretImportId");
        deletedPins.forEach(({ secretImportId }) => secretImportIds.add(secretImportId));
      }
      return Array.from(secretImportIds);
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete pins by secret ids" });
    }
  };

  const findPinnedVersionsByImportIds = async (importIds: string[], tx?: Knex) => {
    try {
      if (!importIds.length) return [];
      const rawDocs = await (tx || db.replicaNode())(TableName.SecretImportVersion)
        .whereIn(`${TableName.SecretImportVersion}.secretImportId`, importIds)
        .join(
          TableName.SecretVersionV2,
          `${TableName.SecretVersionV2}.id`,
          `${TableName.SecretImportVersion}.secretVersionId`
        )
        .leftJoin(
          TableName.SecretVersionV2Tag,
          `${TableName.SecretVersionV2}.id`,
          `${TableName.SecretVersionV2Tag}.${TableName.SecretVersionV2}Id`
        )
        .leftJoin(
          TableName.SecretTag,
          `${TableName.SecretVersionV2Tag}.${TableName.SecretTag}Id`,
          `${TableName.SecretTag}.id`
        )
        .select(selectAllTableCols(TableName.SecretVersionV2))
        .select(db.ref("id").withSchema(TableName.SecretImportVersion).as("pinId"))
        .select(db.ref("secretImportId").withSchema(TableName.SecretImportVersion))
        .select(db.ref("id").withSchema(TableName.SecretTag).as("tagId"))
        .select(db.ref("color").withSchema(TableName.SecretTag).as("tagColor"))
        .select(db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug"))
        .orderBy(`${TableName.SecretVersionV2}.key`, "asc");

      return sqlNestRelationships({
        data: rawDocs,
        key: "pinId",
        parentMapper: (el) => ({ ...SecretVersionsV2Schema.parse(el), secretImportId: el.secretImportId }),
        childrenMapper: [
          {
            key: "tagId",
            label: "tags" as const,
            mapper: ({ tagId: id, tagColor: color, tagSlug: slug }) => ({ id, color, slug, name: slug })
          }
        ]
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "Find pinned versions by import ids" });
    }
  };

  const countPinnedKeysNotInDestination = async (importIds: string[], tx?: Knex) => {
    try {
      if (!importIds.length) return [];
      const conn = tx || db.replicaNode();
      const rows = await conn(TableName.SecretImportVersion)
        .whereIn(`${TableName.SecretImportVersion}.secretImportId`, importIds)
        .join(TableName.SecretImport, `${TableName.SecretImport}.id`, `${TableName.SecretImportVersion}.secretImportId`)
        .join(
          TableName.SecretVersionV2,
          `${TableName.SecretVersionV2}.id`,
          `${TableName.SecretImportVersion}.secretVersionId`
        )
        .whereNotExists(
          conn(TableName.SecretV2)
            .select(`${TableName.SecretV2}.id`)
            .where(`${TableName.SecretV2}.folderId`, db.ref("folderId").withSchema(TableName.SecretImport))
            .where(`${TableName.SecretV2}.key`, db.ref("key").withSchema(TableName.SecretVersionV2))
            .where(`${TableName.SecretV2}.type`, SecretType.Shared)
        )
        .groupBy(`${TableName.SecretImportVersion}.secretImportId`)
        .select(db.ref("secretImportId").withSchema(TableName.SecretImportVersion))
        .countDistinct({ count: `${TableName.SecretVersionV2}.key` });
      return (rows as { secretImportId: string; count: string | number }[]).map(({ secretImportId, count }) => ({
        secretImportId,
        count: Number(count)
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Count pinned keys not in destination" });
    }
  };

  return {
    ...secretImportVersionOrm,
    findPinsByImportFolderId,
    upsertNewerPins,
    pinLatestVersionsToDirectImports,
    moveNewerPinsBySecretIds,
    deletePinsBySecretIds,
    findPinnedVersionsByImportIds,
    countPinnedKeysNotInDestination
  };
};
