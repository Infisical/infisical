import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";

const WRITE_CHUNK_SIZE = 1000;

export type TSecretClassificationDALFactory = ReturnType<typeof secretClassificationDALFactory>;

export const secretClassificationDALFactory = (db: TDbClient) => {
  // The join drops secrets deleted while their type waited to be saved, and secrets of organizations that have
  // classification off. A sub-organization follows its root organization's choice, and `isEnabledByDefault` decides
  // for root organizations that never chose.
  const upsertTypes = async (rows: { secretId: string; type: string }[], isEnabledByDefault: boolean) => {
    try {
      for (const chunk of chunkArray(rows, WRITE_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        await db.raw(
          `
          INSERT INTO ?? ("secretId", "type")
          SELECT input."secretId", input."type"
          FROM unnest(?::uuid[], ?::text[]) AS input("secretId", "type")
          JOIN ?? secret ON secret."id" = input."secretId"
          JOIN ?? folder ON folder."id" = secret."folderId"
          JOIN ?? environment ON environment."id" = folder."envId"
          JOIN ?? project ON project."id" = environment."projectId"
          JOIN ?? organization ON organization."id" = project."orgId"
          JOIN ?? root ON root."id" = COALESCE(organization."rootOrgId", organization."id")
          WHERE COALESCE(root."secretClassificationEnabled", ?)
          ON CONFLICT ("secretId") DO UPDATE SET "type" = excluded."type"
          WHERE ??."type" IS DISTINCT FROM excluded."type"
          `,
          [
            TableName.SecretClassification,
            chunk.map((row) => row.secretId),
            chunk.map((row) => row.type),
            TableName.SecretV2,
            TableName.SecretFolder,
            TableName.Environment,
            TableName.Project,
            TableName.Organization,
            TableName.Organization,
            isEnabledByDefault,
            TableName.SecretClassification
          ]
        );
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

  const deleteByRootOrgId = async (rootOrgId: string) => {
    try {
      await db(TableName.SecretClassification)
        .whereIn("secretId", (query) => {
          void query
            .from(TableName.SecretV2)
            .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
            .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
            .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
            .join(TableName.Organization, `${TableName.Project}.orgId`, `${TableName.Organization}.id`)
            .where(`${TableName.Organization}.id`, rootOrgId)
            .orWhere(`${TableName.Organization}.rootOrgId`, rootOrgId)
            .select(`${TableName.SecretV2}.id`);
        })
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete organization secret classifications" });
    }
  };

  return { upsertTypes, deleteBySecretIds, deleteByRootOrgId };
};
