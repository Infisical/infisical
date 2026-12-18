import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { createIndexConcurrently, withMigrationConnection } from "@app/db/migrations/utils/concurrent-index";
import {
  ProjectType,
  ProjectVersion,
  TableName,
  TIntegrationAuths,
  TProjects,
  TSecretFolders,
  TSecrets,
  TSecretsV2,
  TSecretTagJunction,
  TSecretVersions,
  TSecretVersionsV2,
  TSecretVersionTagJunction
} from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import { TLegacyProjectMigrationCandidate, TLegacyRowStamps } from "./legacy-project-migration-types";

export type TLegacyProjectMigrationDALFactory = ReturnType<typeof legacyProjectMigrationDALFactory>;

const LEGACY_PROJECT_VERSIONS = [ProjectVersion.V1, ProjectVersion.V2];

// The upgrade reads a project's secret versions and tags by these columns, several times per project and once while
// it holds the project's locks. Without an index each read is a sequential scan of the whole table. They are built
// before upgrades start, by the server's job or the upgrade script, rather than by a migration every instance runs.
const LEGACY_READ_INDEXES = [
  { table: TableName.SecretVersion, column: "folderId", name: "idx_secret_versions_folder_id" },
  { table: TableName.JnSecretTag, column: "secretsId", name: "idx_secret_tag_junction_secrets_id" },
  {
    table: TableName.SecretVersionTag,
    column: "secret_versionsId",
    name: "idx_secret_version_tag_junction_secret_versions_id"
  }
];

export type TServerHeldMemberKey = {
  userId: string;
  encryptedProjectKey: string;
  projectKeyNonce: string;
  senderPublicKey: string;
  serverEncryptedPrivateKey: string;
  serverEncryptedPrivateKeyIV: string;
  serverEncryptedPrivateKeyTag: string;
  serverEncryptedPrivateKeyEncoding: string;
};

const UPGRADED_SECRET_FIELDS = [
  "id",
  "key",
  "encryptedValue",
  "encryptedComment",
  "version",
  "type",
  "userId",
  "folderId",
  "skipMultilineEncoding",
  "reminderNote",
  "reminderRepeatDays",
  "metadata"
] as const;
type TUpgradedSecretFields = (typeof UPGRADED_SECRET_FIELDS)[number];

// Reads go to the primary: the migration compares what it decrypted against the rows it locks, and a lagging replica
// would only turn into a retry.
export const legacyProjectMigrationDALFactory = (db: TDbClient) => {
  const findProject = async (projectId: string, tx?: Knex): Promise<TProjects | undefined> => {
    try {
      return await (tx || db)(TableName.Project).where({ id: projectId }).first();
    } catch (error) {
      throw new DatabaseError({ error, name: "FindLegacyProject" });
    }
  };

  const lockProject = async (projectId: string, tx: Knex): Promise<TProjects | undefined> => {
    try {
      return await tx(TableName.Project).where({ id: projectId }).forUpdate().first();
    } catch (error) {
      throw new DatabaseError({ error, name: "LockLegacyProject" });
    }
  };

  // Includes the folders of environments pending deletion, which a restore brings back.
  const findProjectFolders = async (
    projectId: string,
    tx?: Knex
  ): Promise<(TSecretFolders & { environmentDeleteAfter?: Date | null })[]> => {
    try {
      return await (tx || db)(TableName.SecretFolder)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where(`${TableName.Environment}.projectId`, projectId)
        .select(selectAllTableCols(TableName.SecretFolder))
        .select(db.ref("deleteAfter").withSchema(TableName.Environment).as("environmentDeleteAfter"))
        .orderBy(`${TableName.SecretFolder}.id`);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindLegacyProjectFolders" });
    }
  };

  const findLegacySecrets = async (folderIds: string[], tx?: Knex): Promise<TSecrets[]> => {
    if (!folderIds.length) return [];
    try {
      return await (tx || db)(TableName.Secret).whereIn("folderId", folderIds).orderBy("id");
    } catch (error) {
      throw new DatabaseError({ error, name: "FindLegacySecrets" });
    }
  };

  const findLegacySecretVersions = async (folderIds: string[], tx?: Knex): Promise<TSecretVersions[]> => {
    if (!folderIds.length) return [];
    try {
      return await (tx || db)(TableName.SecretVersion).whereIn("folderId", folderIds).orderBy("id");
    } catch (error) {
      throw new DatabaseError({ error, name: "FindLegacySecretVersions" });
    }
  };

  // Also sums the encrypted names, values and comments an upgrade would load. Postgres reads a value's length from its
  // header without loading the value, so this stays cheap however large the values are.
  const countLegacyRows = async (folderIds: string[]) => {
    if (!folderIds.length) return { secrets: 0, versions: 0, bytes: 0 };
    const measure = (table: TableName.Secret | TableName.SecretVersion) =>
      db(table)
        .whereIn("folderId", folderIds)
        .first<{ count: string; bytes: string } | undefined>(
          db.raw("count(*) as count"),
          db.raw(
            `coalesce(sum(octet_length("secretKeyCiphertext") + octet_length("secretValueCiphertext") + coalesce(octet_length("secretCommentCiphertext"), 0)), 0) as bytes`
          )
        );
    try {
      const [secrets, versions] = await Promise.all([measure(TableName.Secret), measure(TableName.SecretVersion)]);
      return {
        secrets: Number(secrets?.count ?? 0),
        versions: Number(versions?.count ?? 0),
        bytes: Number(secrets?.bytes ?? 0) + Number(versions?.bytes ?? 0)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "CountLegacySecrets" });
    }
  };

  const findLegacySecretTags = async (folderIds: string[], tx?: Knex): Promise<TSecretTagJunction[]> => {
    if (!folderIds.length) return [];
    try {
      return await (tx || db)(TableName.JnSecretTag)
        .join(TableName.Secret, `${TableName.JnSecretTag}.secretsId`, `${TableName.Secret}.id`)
        .whereIn(`${TableName.Secret}.folderId`, folderIds)
        .select(selectAllTableCols(TableName.JnSecretTag));
    } catch (error) {
      throw new DatabaseError({ error, name: "FindLegacySecretTags" });
    }
  };

  const findLegacySecretVersionTags = async (folderIds: string[], tx?: Knex): Promise<TSecretVersionTagJunction[]> => {
    if (!folderIds.length) return [];
    try {
      return await (tx || db)(TableName.SecretVersionTag)
        .join(
          TableName.SecretVersion,
          `${TableName.SecretVersionTag}.secret_versionsId`,
          `${TableName.SecretVersion}.id`
        )
        .whereIn(`${TableName.SecretVersion}.folderId`, folderIds)
        .select(selectAllTableCols(TableName.SecretVersionTag));
    } catch (error) {
      throw new DatabaseError({ error, name: "FindLegacySecretVersionTags" });
    }
  };

  const findIntegrationAuths = async (projectId: string, tx?: Knex): Promise<TIntegrationAuths[]> => {
    try {
      return await (tx || db)(TableName.IntegrationAuth).where({ projectId }).orderBy("id");
    } catch (error) {
      throw new DatabaseError({ error, name: "FindLegacyIntegrationAuths" });
    }
  };

  // Blocks every legacy write the migration would otherwise lose until it commits: a new secret or version waits on
  // its folder's key-share lock, and an update or delete waits on the secret's row lock.
  const lockLegacySecrets = async (folderIds: string[], tx: Knex) => {
    if (!folderIds.length) return;
    try {
      await tx(TableName.Secret).whereIn("folderId", folderIds).orderBy("id").forUpdate().select("id");
    } catch (error) {
      throw new DatabaseError({ error, name: "LockLegacySecrets" });
    }
  };

  const findLegacyRowStamps = async (projectId: string, folderIds: string[], tx: Knex): Promise<TLegacyRowStamps> => {
    try {
      const [secrets, versions, integrationAuths] = folderIds.length
        ? await Promise.all([
            tx(TableName.Secret).whereIn("folderId", folderIds).select("id", "version", "updatedAt").orderBy("id"),
            tx(TableName.SecretVersion).whereIn("folderId", folderIds).select("id").orderBy("id"),
            tx(TableName.IntegrationAuth).where({ projectId }).select("id", "updatedAt").orderBy("id")
          ])
        : [[], [], await tx(TableName.IntegrationAuth).where({ projectId }).select("id", "updatedAt").orderBy("id")];

      return {
        secrets,
        versionIds: versions.map(({ id }) => id),
        integrationAuths
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "FindLegacyRowStamps" });
    }
  };

  const findUpgradedSecrets = async (folderIds: string[]): Promise<Pick<TSecretsV2, TUpgradedSecretFields>[]> => {
    if (!folderIds.length) return [];
    try {
      return await db(TableName.SecretV2)
        .whereIn("folderId", folderIds)
        .select(...UPGRADED_SECRET_FIELDS);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindUpgradedSecrets" });
    }
  };

  const findUpgradedSecretVersions = async (
    folderIds: string[]
  ): Promise<Pick<TSecretVersionsV2, TUpgradedSecretFields | "secretId">[]> => {
    if (!folderIds.length) return [];
    try {
      return await db(TableName.SecretVersionV2)
        .whereIn("folderId", folderIds)
        .select(...UPGRADED_SECRET_FIELDS, "secretId");
    } catch (error) {
      throw new DatabaseError({ error, name: "FindUpgradedSecretVersions" });
    }
  };

  const countV3Rows = async (folderIds: string[], tx: Knex) => {
    if (!folderIds.length) return { secrets: 0, versions: 0 };
    try {
      const [secrets, versions] = await Promise.all([
        tx(TableName.SecretV2).whereIn("folderId", folderIds).count("*", { as: "count" }).first(),
        tx(TableName.SecretVersionV2).whereIn("folderId", folderIds).count("*", { as: "count" }).first()
      ]);
      return { secrets: Number(secrets?.count ?? 0), versions: Number(versions?.count ?? 0) };
    } catch (error) {
      throw new DatabaseError({ error, name: "CountMigratedSecrets" });
    }
  };

  // Whether the org already holds the KMS key and data key the key service would otherwise make on first use.
  const hasOrganizationKmsKeys = async (orgId: string) => {
    try {
      const org = await db(TableName.Organization)
        .where({ id: orgId })
        .whereNotNull("kmsDefaultKeyId")
        .whereNotNull("kmsEncryptedDataKey")
        .first("id");
      return Boolean(org);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOrganizationKmsKeys" });
    }
  };

  // An interrupted concurrent build leaves an invalid index under the same name, which counts as missing.
  const findMissingReadIndexes = async (): Promise<string[]> => {
    try {
      const valid = await db("pg_class")
        .join("pg_index", "pg_index.indexrelid", "pg_class.oid")
        .whereIn(
          "pg_class.relname",
          LEGACY_READ_INDEXES.map(({ name }) => name)
        )
        .where("pg_index.indisvalid", true)
        .select<{ relname: string }[]>("pg_class.relname");
      const validNames = new Set(valid.map(({ relname }) => relname));
      return LEGACY_READ_INDEXES.filter(({ name }) => !validNames.has(name)).map(({ name }) => name);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindMissingLegacyReadIndexes" });
    }
  };

  const buildReadIndexes = async (names: string[]) => {
    const indexes = LEGACY_READ_INDEXES.filter(({ name }) => names.includes(name));
    try {
      await withMigrationConnection(db, async (raw) => {
        for (const { table, column, name } of indexes) {
          // eslint-disable-next-line no-await-in-loop
          await createIndexConcurrently(raw, name, `ON "${table}" ("${column}")`);
        }
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "BuildLegacyReadIndexes" });
    }
  };

  // Every copy of the project key whose holder's private key the server stored at login and whose sender's public
  // key still exists, newest first. Holders need not be direct members: a group grants its users a copy too, and any
  // copy opens the same key (each is checked against a secret before use).
  const findServerHeldMemberKeys = async (projectId: string): Promise<TServerHeldMemberKey[]> => {
    try {
      const rows = await db(TableName.ProjectKeys)
        .join(TableName.Users, `${TableName.ProjectKeys}.receiverId`, `${TableName.Users}.id`)
        .join(TableName.UserEncryptionKey, `${TableName.UserEncryptionKey}.userId`, `${TableName.Users}.id`)
        .join(
          db(TableName.UserEncryptionKey).as("senderKeys"),
          `${TableName.ProjectKeys}.senderId`,
          "senderKeys.userId"
        )
        .where(`${TableName.ProjectKeys}.projectId`, projectId)
        .where(`${TableName.Users}.isGhost`, false)
        .whereNotNull(`${TableName.UserEncryptionKey}.serverEncryptedPrivateKey`)
        .whereNotNull(`${TableName.UserEncryptionKey}.serverEncryptedPrivateKeyIV`)
        .whereNotNull(`${TableName.UserEncryptionKey}.serverEncryptedPrivateKeyTag`)
        .whereNotNull(`${TableName.UserEncryptionKey}.serverEncryptedPrivateKeyEncoding`)
        .whereNotNull("senderKeys.publicKey")
        .select(
          db.ref("id").withSchema(TableName.Users).as("userId"),
          db.ref("encryptedKey").withSchema(TableName.ProjectKeys).as("encryptedProjectKey"),
          db.ref("nonce").withSchema(TableName.ProjectKeys).as("projectKeyNonce"),
          db.ref("publicKey").withSchema("senderKeys").as("senderPublicKey"),
          db.ref("serverEncryptedPrivateKey").withSchema(TableName.UserEncryptionKey),
          db.ref("serverEncryptedPrivateKeyIV").withSchema(TableName.UserEncryptionKey),
          db.ref("serverEncryptedPrivateKeyTag").withSchema(TableName.UserEncryptionKey),
          db.ref("serverEncryptedPrivateKeyEncoding").withSchema(TableName.UserEncryptionKey)
        )
        .orderBy(`${TableName.ProjectKeys}.createdAt`, "desc");
      return rows as TServerHeldMemberKey[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindServerHeldMemberKeys" });
    }
  };

  // Legacy projects the server can move by itself (scenario C), in id order after the cursor. A project with no
  // secrets needs no key; any other needs a bot or a user holding the project key in a form the server can open:
  // a stored private key and a sender whose public key still exists. Every upgrade status is included: the old job
  // left IN_PROGRESS behind whenever its worker died, and if it really is running, its inserts and ours use the same
  // row ids, so only one of them can commit.
  const findAutoMigrationCandidates = async ({
    hasSecrets,
    afterId,
    limit
  }: {
    hasSecrets: boolean;
    afterId?: string;
    limit: number;
  }): Promise<TLegacyProjectMigrationCandidate[]> => {
    try {
      const projectHasSecrets = db(TableName.Secret)
        .join(TableName.SecretFolder, `${TableName.Secret}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .whereRaw(`"${TableName.Environment}"."projectId" = "${TableName.Project}"."id"`)
        .select(db.raw("1"));

      const query = db(TableName.Project)
        .whereIn(`${TableName.Project}.version`, LEGACY_PROJECT_VERSIONS)
        .where(`${TableName.Project}.type`, ProjectType.SecretManager)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .select(
          db.ref("id").withSchema(TableName.Project),
          db.ref("orgId").withSchema(TableName.Project),
          db.ref("version").withSchema(TableName.Project)
        )
        .orderBy(`${TableName.Project}.id`)
        .limit(limit);

      if (afterId) void query.where(`${TableName.Project}.id`, ">", afterId);

      if (!hasSecrets) {
        void query.whereNotExists(projectHasSecrets);
        return await query;
      }

      void query.whereExists(projectHasSecrets).where((qb) => {
        void qb
          .whereExists(
            db(TableName.ProjectBot)
              .join(
                TableName.UserEncryptionKey,
                `${TableName.ProjectBot}.senderId`,
                `${TableName.UserEncryptionKey}.userId`
              )
              .whereRaw(`"${TableName.ProjectBot}"."projectId" = "${TableName.Project}"."id"`)
              .whereNotNull(`${TableName.ProjectBot}.encryptedProjectKey`)
              .whereNotNull(`${TableName.ProjectBot}.encryptedProjectKeyNonce`)
              .whereNotNull(`${TableName.UserEncryptionKey}.publicKey`)
              .select(db.raw("1"))
          )
          .orWhereExists(
            db(TableName.ProjectKeys)
              .join(TableName.Users, `${TableName.ProjectKeys}.receiverId`, `${TableName.Users}.id`)
              .join(TableName.UserEncryptionKey, `${TableName.UserEncryptionKey}.userId`, `${TableName.Users}.id`)
              .join(
                db(TableName.UserEncryptionKey).as("senderKeys"),
                `${TableName.ProjectKeys}.senderId`,
                "senderKeys.userId"
              )
              .whereRaw(`"${TableName.ProjectKeys}"."projectId" = "${TableName.Project}"."id"`)
              .where(`${TableName.Users}.isGhost`, false)
              .whereNotNull(`${TableName.UserEncryptionKey}.serverEncryptedPrivateKey`)
              .whereNotNull("senderKeys.publicKey")
              .select(db.raw("1"))
          );
      });
      return await query;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindLegacyProjectMigrationCandidates" });
    }
  };

  return {
    findProject,
    lockProject,
    findProjectFolders,
    findLegacySecrets,
    findLegacySecretVersions,
    countLegacyRows,
    findLegacySecretTags,
    findLegacySecretVersionTags,
    findIntegrationAuths,
    lockLegacySecrets,
    findLegacyRowStamps,
    countV3Rows,
    hasOrganizationKmsKeys,
    findMissingReadIndexes,
    buildReadIndexes,
    findServerHeldMemberKeys,
    findUpgradedSecrets,
    findUpgradedSecretVersions,
    findAutoMigrationCandidates
  };
};
