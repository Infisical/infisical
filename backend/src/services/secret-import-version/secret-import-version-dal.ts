import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { SecretType, SecretVersionsV2Schema, TableName, TSecretImportVersionsInsert } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray, groupBy } from "@app/lib/fn";
import { ormify, selectAllTableCols } from "@app/lib/knex";

export type TSecretImportVersionDALFactory = ReturnType<typeof secretImportVersionDALFactory>;

const UPSERT_CHUNK_SIZE = 500;
const SECRET_ID_CHUNK_SIZE = 1000;

type TPinnedSecretTag = { id: string; color?: string | null; slug: string; name: string };
type TTagRow = { tagId: string; tagColor?: string | null; tagSlug: string };
type TPinnedSecretMetadata = { key: string; value?: string | null; encryptedValue?: Buffer | null };
type TStoredVersionMetadata = { version: number; metadata: unknown };

export const pickPinnedVersionMetadata = ({
  version,
  liveVersion,
  liveMetadata,
  storedMetadataNewestFirst
}: {
  version: number;
  liveVersion?: number | null;
  liveMetadata: TPinnedSecretMetadata[];
  storedMetadataNewestFirst: TStoredVersionMetadata[];
}): TPinnedSecretMetadata[] => {
  if (liveVersion === version) return liveMetadata;
  const inherited = storedMetadataNewestFirst.find((stored) => stored.version <= version)?.metadata;
  if (!Array.isArray(inherited)) return [];
  return (inherited as { key: string; value?: string | null; encryptedValue?: string | null }[]).map(
    ({ key, value, encryptedValue }) => ({
      key,
      value: value ?? null,
      encryptedValue: encryptedValue ? Buffer.from(encryptedValue, "base64") : null
    })
  );
};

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
        .whereNull(`${TableName.SecretImportVersion}.deletedAt`)
        .select(
          db.ref("secretId").withSchema(TableName.SecretImportVersion),
          db.ref("secretVersionId").withSchema(TableName.SecretImportVersion),
          db.ref("secretImportId").withSchema(TableName.SecretImportVersion),
          db.ref("position").withSchema(TableName.SecretImport),
          db.ref("version").withSchema(TableName.SecretVersionV2),
          db.ref("key").withSchema(TableName.SecretVersionV2),
          db.ref("createdAt").withSchema(TableName.SecretVersionV2)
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
      secretImportIds
    }: { sourceFolderId: string; secretIds: string[]; secretImportIds: string[] },
    tx: Knex
  ) => {
    if (!secretImportIds.length) return [];
    try {
      const movedImportIds = new Set<string>();
      for (const secretIdChunk of chunkArray(secretIds, SECRET_ID_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const { rows: movedPins } = await tx.raw<{ rows: { secretImportId: string }[] }>(
          `
          UPDATE ?? AS pin
          SET "secretVersionId" = latest."id"
          FROM (?) AS latest
          WHERE pin."secretId" = latest."secretId"
            AND pin."secretImportId" IN (${secretImportIds.map(() => "?").join(", ")})
            AND latest."version" > (SELECT "version" FROM ?? WHERE "id" = pin."secretVersionId")
          RETURNING pin."secretImportId"
          `,
          [
            TableName.SecretImportVersion,
            latestSharedVersions(tx, sourceFolderId, secretIdChunk),
            ...secretImportIds,
            TableName.SecretVersionV2
          ]
        );
        movedPins.forEach(({ secretImportId }) => movedImportIds.add(secretImportId));
      }
      return Array.from(movedImportIds);
    } catch (error) {
      throw new DatabaseError({ error, name: "Move newer pins by secret ids" });
    }
  };

  const deletePinsBySecretIds = async (
    { secretIds, secretImportIds }: { secretIds: string[]; secretImportIds: string[] },
    tx: Knex
  ) => {
    if (!secretImportIds.length) return [];
    try {
      const changedImportIds = new Set<string>();
      for (const secretIdChunk of chunkArray(secretIds, SECRET_ID_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const deletedPins = await tx(TableName.SecretImportVersion)
          .whereIn("secretId", secretIdChunk)
          .whereIn("secretImportId", secretImportIds)
          .delete()
          .returning("secretImportId");
        deletedPins.forEach(({ secretImportId }) => changedImportIds.add(secretImportId));
      }
      return Array.from(changedImportIds);
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete pins by secret ids" });
    }
  };

  const softDeletePinsByImportIds = async (secretImportIds: string[], tx: Knex) => {
    if (!secretImportIds.length) return [];
    try {
      const softDeletedPins = await tx(TableName.SecretImportVersion)
        .whereIn("secretImportId", secretImportIds)
        .whereNull("deletedAt")
        .update({ deletedAt: new Date() })
        .returning("secretImportId");
      return Array.from(new Set(softDeletedPins.map(({ secretImportId }) => secretImportId)));
    } catch (error) {
      throw new DatabaseError({ error, name: "Soft delete pins by import ids" });
    }
  };

  const restorePinsByImportIds = async (secretImportIds: string[], tx: Knex) => {
    if (!secretImportIds.length) return [];
    try {
      const restoredPins = await tx(TableName.SecretImportVersion)
        .whereIn("secretImportId", secretImportIds)
        .whereNotNull("deletedAt")
        .update({ deletedAt: null })
        .returning("secretImportId");
      return Array.from(new Set(restoredPins.map(({ secretImportId }) => secretImportId)));
    } catch (error) {
      throw new DatabaseError({ error, name: "Restore pins by import ids" });
    }
  };

  const findTagsBySecretIds = async (secretIds: string[], tx?: Knex) => {
    try {
      const conn = tx || db.replicaNode();
      const tagsBySecretId = new Map<string, TPinnedSecretTag[]>();
      const lastRecordedTagsBySecretId = new Map<string, TPinnedSecretTag[]>();
      const addTag = (
        tagsOfSecrets: Map<string, TPinnedSecretTag[]>,
        secretId: string,
        { tagId, tagColor, tagSlug }: TTagRow
      ) => {
        const tags = tagsOfSecrets.get(secretId) ?? [];
        // the tag junctions have no unique constraint on their pair, so a secret can hold one tag twice
        if (tags.some(({ id }) => id === tagId)) return;
        tags.push({ id: tagId, color: tagColor, slug: tagSlug, name: tagSlug });
        tagsOfSecrets.set(secretId, tags);
      };

      for (const secretIdChunk of chunkArray([...new Set(secretIds)], SECRET_ID_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const [liveTagRows, liveSecrets] = await Promise.all([
          conn(TableName.SecretV2JnTag)
            .whereIn(`${TableName.SecretV2JnTag}.${TableName.SecretV2}Id`, secretIdChunk)
            .join(
              TableName.SecretTag,
              `${TableName.SecretV2JnTag}.${TableName.SecretTag}Id`,
              `${TableName.SecretTag}.id`
            )
            .select(
              db.ref(`${TableName.SecretV2}Id`).withSchema(TableName.SecretV2JnTag).as("secretId"),
              db.ref("id").withSchema(TableName.SecretTag).as("tagId"),
              db.ref("color").withSchema(TableName.SecretTag).as("tagColor"),
              db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug")
            )
            .orderBy(`${TableName.SecretTag}.createdAt`, "asc")
            .orderBy(`${TableName.SecretTag}.id`, "asc"),
          conn(TableName.SecretV2).whereIn("id", secretIdChunk).select("id")
        ]);
        (liveTagRows as (TTagRow & { secretId: string })[]).forEach((row) =>
          addTag(tagsBySecretId, row.secretId, row)
        );

        // A held import keeps the pin of a deleted secret until its change request merges, and the secret's tag rows
        // went with it. Versions get tag rows only when a write set tags, and a write that clears them leaves none, so
        // the newest version that has any holds either the secret's final tags or tags it lost before it was deleted.
        // They are returned apart from the live ones, for callers to require access with and without them.
        const liveSecretIds = new Set(liveSecrets.map(({ id }) => id as string));
        const deletedSecretIds = secretIdChunk.filter((secretId) => !liveSecretIds.has(secretId));
        if (deletedSecretIds.length) {
          // eslint-disable-next-line no-await-in-loop
          const versionTagRows = (await conn(TableName.SecretVersionV2)
            .whereIn(`${TableName.SecretVersionV2}.secretId`, deletedSecretIds)
            .join(
              TableName.SecretVersionV2Tag,
              `${TableName.SecretVersionV2Tag}.${TableName.SecretVersionV2}Id`,
              `${TableName.SecretVersionV2}.id`
            )
            .join(
              TableName.SecretTag,
              `${TableName.SecretVersionV2Tag}.${TableName.SecretTag}Id`,
              `${TableName.SecretTag}.id`
            )
            .select(
              db.ref("secretId").withSchema(TableName.SecretVersionV2),
              db.ref("version").withSchema(TableName.SecretVersionV2),
              db.ref("id").withSchema(TableName.SecretTag).as("tagId"),
              db.ref("color").withSchema(TableName.SecretTag).as("tagColor"),
              db.ref("slug").withSchema(TableName.SecretTag).as("tagSlug")
            )
            .orderBy(`${TableName.SecretTag}.createdAt`, "asc")
            .orderBy(`${TableName.SecretTag}.id`, "asc")) as (TTagRow & { secretId: string; version: number })[];

          const newestTaggedVersion = new Map<string, number>();
          versionTagRows.forEach(({ secretId, version }) => {
            newestTaggedVersion.set(secretId, Math.max(newestTaggedVersion.get(secretId) ?? version, version));
          });
          versionTagRows
            .filter(({ secretId, version }) => newestTaggedVersion.get(secretId) === version)
            .forEach((row) => addTag(lastRecordedTagsBySecretId, row.secretId, row));
        }
      }
      return { tagsBySecretId, lastRecordedTagsBySecretId };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find tags by secret ids" });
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
        .leftJoin(TableName.SecretV2, `${TableName.SecretV2}.id`, `${TableName.SecretVersionV2}.secretId`)
        .whereNull(`${TableName.SecretImportVersion}.deletedAt`)
        .select(selectAllTableCols(TableName.SecretVersionV2))
        .select(db.ref("secretImportId").withSchema(TableName.SecretImportVersion))
        .select(db.ref("version").withSchema(TableName.SecretV2).as("liveVersion"))
        .orderBy(`${TableName.SecretVersionV2}.key`, "asc");
      if (!versions.length) return [];

      // A version gets tag rows and metadata only when its write passed them, so a value-only update leaves the pinned
      // version with none. Tags come from the live secret, the same ones a direct read checks. A deleted secret has
      // none left, only the last tags its versions recorded (lastRecordedTags). Metadata is the pinned version's own:
      // the live rows only while the pin is the secret's current version, otherwise what the newest version up to the
      // pin stored.
      const livePinSecretIds = new Set<string>();
      const olderPinSecretIds = new Set<string>();
      versions.forEach(({ secretId, version, liveVersion }) => {
        (version === liveVersion ? livePinSecretIds : olderPinSecretIds).add(secretId as string);
      });
      const findLiveMetadata = async () => {
        const liveRows: (TPinnedSecretMetadata & { secretId?: string | null })[] = [];
        for (const secretIdChunk of chunkArray([...livePinSecretIds], SECRET_ID_CHUNK_SIZE)) {
          // eslint-disable-next-line no-await-in-loop
          const rows = await conn(TableName.ResourceMetadata)
            .whereIn("secretId", secretIdChunk)
            .select("id", "key", "value", "encryptedValue", "secretId")
            .orderBy(`${TableName.ResourceMetadata}.createdAt`, "asc")
            .orderBy(`${TableName.ResourceMetadata}.id`, "asc");
          liveRows.push(...rows);
        }
        return liveRows;
      };
      const findStoredVersionMetadata = async () => {
        const storedRows: (TStoredVersionMetadata & { secretId: string })[] = [];
        for (const secretIdChunk of chunkArray([...olderPinSecretIds], SECRET_ID_CHUNK_SIZE)) {
          // eslint-disable-next-line no-await-in-loop
          const rows = await conn(TableName.SecretVersionV2)
            .whereIn("secretId", secretIdChunk)
            .whereRaw(`jsonb_typeof("metadata") = 'array'`)
            .select("secretId", "version", "metadata")
            .orderBy("version", "desc");
          storedRows.push(...(rows as typeof storedRows));
        }
        return storedRows;
      };
      const [{ tagsBySecretId, lastRecordedTagsBySecretId }, liveMetadataRows, storedMetadataRows] = await Promise.all([
        findTagsBySecretIds(
          versions.map(({ secretId }) => secretId as string),
          tx
        ),
        findLiveMetadata(),
        findStoredVersionMetadata()
      ]);

      const liveMetadataBySecretId = groupBy(liveMetadataRows, ({ secretId }) => secretId as string);
      const storedMetadataBySecretId = groupBy(storedMetadataRows, ({ secretId }) => secretId);

      return versions.map(({ secretImportId, liveVersion, ...version }) => {
        const parsedVersion = SecretVersionsV2Schema.parse(version);
        return {
          ...parsedVersion,
          secretImportId: secretImportId as string,
          tags: tagsBySecretId.get(parsedVersion.secretId) ?? [],
          lastRecordedTags: lastRecordedTagsBySecretId.get(parsedVersion.secretId) ?? [],
          secretMetadata: pickPinnedVersionMetadata({
            version: parsedVersion.version,
            liveVersion: liveVersion as number | null,
            liveMetadata: (liveMetadataBySecretId[parsedVersion.secretId] ?? []).map(
              ({ key, value, encryptedValue }) => ({ key, value, encryptedValue })
            ),
            storedMetadataNewestFirst: storedMetadataBySecretId[parsedVersion.secretId] ?? []
          })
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
        .whereNull(`${TableName.SecretImportVersion}.deletedAt`)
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
    softDeletePinsByImportIds,
    restorePinsByImportIds,
    findPinnedVersionsByImportIds,
    findTagsBySecretIds,
    countPinnedKeysNotInDestination
  };
};
