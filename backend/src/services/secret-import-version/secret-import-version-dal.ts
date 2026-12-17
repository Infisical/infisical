import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TSecretImportVersionsInsert } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";
import { ormify } from "@app/lib/knex";

export type TSecretImportVersionDALFactory = ReturnType<typeof secretImportVersionDALFactory>;

const UPSERT_CHUNK_SIZE = 500;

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

  return { ...secretImportVersionOrm, findPinsByImportFolderId, upsertNewerPins };
};
