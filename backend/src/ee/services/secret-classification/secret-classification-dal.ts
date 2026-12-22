import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";

const WRITE_CHUNK_SIZE = 1000;

export type TSecretClassificationDALFactory = ReturnType<typeof secretClassificationDALFactory>;

export const secretClassificationDALFactory = (db: TDbClient) => {
  // A secret deleted while its type waited to be saved is skipped, since the foreign key would refuse it. One deleted
  // between the lookup and the insert fails the flush, and the next flush retries without it.
  const upsertTypes = async (rows: { secretId: string; type: string }[]) => {
    try {
      for (const chunk of chunkArray(rows, WRITE_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        const existingSecrets = await db(TableName.SecretV2)
          .whereIn(
            "id",
            chunk.map((row) => row.secretId)
          )
          .select("id");
        const existing = new Set(existingSecrets.map((secret) => secret.id));
        const liveRows = chunk.filter((row) => existing.has(row.secretId));
        if (liveRows.length) {
          // eslint-disable-next-line no-await-in-loop
          await db(TableName.SecretClassification)
            .insert(liveRows)
            .onConflict("secretId")
            .merge(["type"])
            .where(`${TableName.SecretClassification}.type`, "<>", db.raw("excluded.??", ["type"]));
        }
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Upsert secret classifications" });
    }
  };

  const deleteBySecretIds = async (secretIds: string[]) => {
    try {
      for (const chunk of chunkArray(secretIds, WRITE_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        await db(TableName.SecretClassification).whereIn("secretId", chunk).delete();
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete secret classifications" });
    }
  };

  return { upsertTypes, deleteBySecretIds };
};
