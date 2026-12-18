import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { SecretType, SecretVersionsV2Schema, TableName, TSecretImportVersionsInsert } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray, groupBy } from "@app/lib/fn";
import { ormify, selectAllTableCols } from "@app/lib/knex";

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

  const findPinsByImportId = async (secretImportId: string, tx: Knex) => {
    try {
      const pins = await tx(TableName.SecretImportVersion)
        .join(
          TableName.SecretVersionV2,
          `${TableName.SecretVersionV2}.id`,
          `${TableName.SecretImportVersion}.secretVersionId`
        )
        .where(`${TableName.SecretImportVersion}.secretImportId`, secretImportId)
        .select(
          db.ref("id").withSchema(TableName.SecretImportVersion),
          db.ref("secretId").withSchema(TableName.SecretImportVersion),
          db.ref("secretVersionId").withSchema(TableName.SecretImportVersion),
          db.ref("version").withSchema(TableName.SecretVersionV2)
        );
      return pins;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find pins by import id" });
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

  const findImportsPinningSecretIds = async (secretIds: string[], tx: Knex) => {
    try {
      const importsById = new Map<
        string,
        { id: string; folderId: string; importEnv: string; importPath: string; ignoreChangePolicy: boolean }
      >();
      for (const secretIdChunk of chunkArray(secretIds, SECRET_ID_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const pinningImports = await tx(TableName.SecretImport)
          .whereIn(
            `${TableName.SecretImport}.id`,
            tx(TableName.SecretImportVersion).whereIn("secretId", secretIdChunk).select("secretImportId")
          )
          .select(
            db.ref("id").withSchema(TableName.SecretImport),
            db.ref("folderId").withSchema(TableName.SecretImport),
            db.ref("importEnv").withSchema(TableName.SecretImport),
            db.ref("importPath").withSchema(TableName.SecretImport),
            db.ref("ignoreChangePolicy").withSchema(TableName.SecretImport)
          );
        pinningImports.forEach((pinningImport) => importsById.set(pinningImport.id, pinningImport));
      }
      return Array.from(importsById.values());
    } catch (error) {
      throw new DatabaseError({ error, name: "Find imports pinning secret ids" });
    }
  };

  const moveNewerPinsBySecretIds = async (
    {
      sourceFolderId,
      secretIds,
      excludeImportIds = []
    }: { sourceFolderId: string; secretIds: string[]; excludeImportIds?: string[] },
    tx: Knex
  ) => {
    try {
      const secretImportIds = new Set<string>();
      for (const secretIdChunk of chunkArray(secretIds, SECRET_ID_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const { rows: movedPins } = await tx.raw<{ rows: { secretImportId: string }[] }>(
          `
          UPDATE ?? AS pin
          SET "secretVersionId" = latest."id"
          FROM (?) AS latest
          WHERE pin."secretId" = latest."secretId"
            ${excludeImportIds.length ? `AND pin."secretImportId" NOT IN (${excludeImportIds.map(() => "?").join(", ")})` : ""}
            AND latest."version" > (SELECT "version" FROM ?? WHERE "id" = pin."secretVersionId")
          RETURNING pin."secretImportId"
          `,
          [
            TableName.SecretImportVersion,
            latestSharedVersions(tx, sourceFolderId, secretIdChunk),
            ...excludeImportIds,
            TableName.SecretVersionV2
          ]
        );
        movedPins.forEach(({ secretImportId }) => secretImportIds.add(secretImportId));
      }
      return Array.from(secretImportIds);
    } catch (error) {
      throw new DatabaseError({ error, name: "Move newer pins by secret ids" });
    }
  };

  const deletePinsBySecretIds = async (
    { secretIds, excludeImportIds = [] }: { secretIds: string[]; excludeImportIds?: string[] },
    tx: Knex
  ) => {
    try {
      const secretImportIds = new Set<string>();
      for (const secretIdChunk of chunkArray(secretIds, SECRET_ID_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const deletedPins = await tx(TableName.SecretImportVersion)
          .whereIn("secretId", secretIdChunk)
          .where((qb) => {
            if (excludeImportIds.length) void qb.whereNotIn("secretImportId", excludeImportIds);
          })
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
      const conn = tx || db.replicaNode();
      const versions = await conn(TableName.SecretImportVersion)
        .whereIn(`${TableName.SecretImportVersion}.secretImportId`, importIds)
        .join(
          TableName.SecretVersionV2,
          `${TableName.SecretVersionV2}.id`,
          `${TableName.SecretImportVersion}.secretVersionId`
        )
        .select(selectAllTableCols(TableName.SecretVersionV2))
        .select(db.ref("secretImportId").withSchema(TableName.SecretImportVersion))
        .orderBy(`${TableName.SecretVersionV2}.key`, "asc");
      if (!versions.length) return [];

      // A version gets tag rows and metadata only when its write passed them, so a value-only update leaves the pinned
      // version with none. Tags and metadata come from the live secret instead, the same ones a direct read checks. This won't change current behavior
      // TODO: check the permissions tag on this again
      const pinnedSecretIds = conn(TableName.SecretImportVersion)
        .whereIn("secretImportId", importIds)
        .select("secretId");
      const [tagRows, metadataRows] = await Promise.all([
        conn(TableName.SecretV2JnTag)
          .whereIn(`${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`, pinnedSecretIds)
          .join(TableName.SecretTag, `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`, `${TableName.SecretTag}.id`)
          .select(
            db.ref(`${TableName.SecretV2}Id`).withSchema(TableName.SecretV2JnTag).as("secretId"),
            db.ref("id").withSchema(TableName.SecretTag).as("tagId"),
            db.ref("color").withSchema(TableName.SecretTag).as("tagColor"),
            db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug")
          )
          .orderBy(`${TableName.SecretTag}.createdAt`, "asc")
          .orderBy(`${TableName.SecretTag}.id`, "asc"),
        conn(TableName.ResourceMetadata)
          .whereIn("secretId", pinnedSecretIds)
          .select("id", "key", "value", "encryptedValue", "secretId")
          .orderBy(`${TableName.ResourceMetadata}.createdAt`, "asc")
          .orderBy(`${TableName.ResourceMetadata}.id`, "asc")
      ]);

      const tagsBySecretId = new Map<string, { id: string; color?: string | null; slug: string; name: string }[]>();
      tagRows.forEach(({ secretId, tagId, tagColor, tagSlug }) => {
        const tags = tagsBySecretId.get(secretId) ?? [];
        // the tag junction has no unique constraint on its pair, so a secret can hold one tag twice
        if (tags.some(({ id }) => id === tagId)) return;
        tags.push({ id: tagId, color: tagColor, slug: tagSlug, name: tagSlug });
        tagsBySecretId.set(secretId, tags);
      });
      const metadataBySecretId = groupBy(metadataRows, ({ secretId }) => secretId as string);

      return versions.map(({ secretImportId, ...version }) => {
        const parsedVersion = SecretVersionsV2Schema.parse(version);
        return {
          ...parsedVersion,
          secretImportId: secretImportId as string,
          tags: tagsBySecretId.get(parsedVersion.secretId) ?? [],
          secretMetadata: (metadataBySecretId[parsedVersion.secretId] ?? []).map(({ key, value, encryptedValue }) => ({
            key,
            value,
            encryptedValue
          }))
        };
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
    findPinsByImportId,
    upsertNewerPins,
    pinLatestVersionsToDirectImports,
    findImportsPinningSecretIds,
    moveNewerPinsBySecretIds,
    deletePinsBySecretIds,
    findPinnedVersionsByImportIds,
    countPinnedKeysNotInDestination
  };
};
