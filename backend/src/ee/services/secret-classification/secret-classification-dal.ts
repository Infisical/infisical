import { TDbClient } from "@app/db";
import { ProjectType, TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";

const WRITE_CHUNK_SIZE = 1000;

export type TSecretClassificationDALFactory = ReturnType<typeof secretClassificationDALFactory>;

export const secretClassificationDALFactory = (db: TDbClient) => {
  // The join drops secrets deleted while their type waited to be saved, and secrets of organizations that have
  // classification off. `isEnabledByDefault` decides for organizations that never chose.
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
          WHERE COALESCE(organization."secretClassificationEnabled", ?)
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

  const deleteByOrgId = async (orgId: string) => {
    try {
      await db(TableName.SecretClassification)
        .whereIn("secretId", (query) => {
          void query
            .from(TableName.SecretV2)
            .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
            .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
            .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
            .where(`${TableName.Project}.orgId`, orgId)
            .select(`${TableName.SecretV2}.id`);
        })
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete organization secret classifications" });
    }
  };

  // Secrets a rotation already manages are left out: nothing about them needs attention.
  const countByTypeForOrg = async (orgId: string, staleBefore: Date) => {
    try {
      const rows = await db
        .replicaNode()(TableName.SecretClassification)
        .join(TableName.SecretV2, `${TableName.SecretClassification}.secretId`, `${TableName.SecretV2}.id`)
        .join(TableName.SecretFolder, `${TableName.SecretV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .where(`${TableName.Project}.type`, ProjectType.SecretManager)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .whereNull(`${TableName.SecretV2}.userId`)
        .whereNotExists((query) => {
          void query
            .from(TableName.SecretRotationV2SecretMapping)
            .whereRaw("?? = ??", [`${TableName.SecretRotationV2SecretMapping}.secretId`, `${TableName.SecretV2}.id`])
            .select(db.raw("1"));
        })
        .groupBy(`${TableName.SecretClassification}.type`)
        .select(
          db.ref("type").withSchema(TableName.SecretClassification),
          db.raw("count(*)::int as ??", ["count"]),
          db.raw("(count(*) filter (where ?? < ?))::int as ??", [
            `${TableName.SecretV2}.updatedAt`,
            staleBefore,
            "staleCount"
          ])
        )
        .orderBy([
          { column: "count", order: "desc" },
          { column: "type", order: "asc" }
        ]);

      return rows as unknown as { type: string; count: number; staleCount: number }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Count secret classifications by type" });
    }
  };

  return { upsertTypes, deleteBySecretIds, deleteByOrgId, countByTypeForOrg };
};
