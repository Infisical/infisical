import { Knex } from "knex";

import { TDbClient } from "@app/db";
import {
  AccessScope,
  ProjectType,
  ProjectUpgradeStatus,
  ProjectVersion,
  TableName,
  TIntegrationAuths,
  TProjects,
  TSecretFolders,
  TSecrets,
  TSecretTagJunction,
  TSecretVersions,
  TSecretVersionTagJunction,
  TUserEncryptionKeys
} from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols } from "@app/lib/knex";

import { TLegacyProjectMigrationCandidate, TLegacyRowStamps } from "./legacy-project-migration-types";

export type TLegacyProjectMigrationDALFactory = ReturnType<typeof legacyProjectMigrationDALFactory>;

const LEGACY_PROJECT_VERSIONS = [ProjectVersion.V1, ProjectVersion.V2];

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

export type TMemberPasswordKey = Pick<
  TUserEncryptionKeys,
  | "protectedKey"
  | "protectedKeyIV"
  | "protectedKeyTag"
  | "encryptedPrivateKey"
  | "iv"
  | "tag"
  | "salt"
  | "encryptionVersion"
> & {
  encryptedProjectKey: string;
  projectKeyNonce: string;
  senderPublicKey: string | null;
};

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

  // Includes folders of environments waiting out their deletion grace period, since restoring one brings its
  // secrets back.
  const findProjectFolders = async (projectId: string, tx?: Knex): Promise<TSecretFolders[]> => {
    try {
      return await (tx || db)(TableName.SecretFolder)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .where(`${TableName.Environment}.projectId`, projectId)
        .select(selectAllTableCols(TableName.SecretFolder))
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

  // Current, non-ghost members whose private key the server stored at login, newest key first.
  const findServerHeldMemberKeys = async (projectId: string): Promise<TServerHeldMemberKey[]> => {
    try {
      const rows = await db(TableName.Membership)
        .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
        .join(TableName.ProjectKeys, (qb) => {
          void qb
            .on(`${TableName.ProjectKeys}.receiverId`, `${TableName.Users}.id`)
            .andOn(`${TableName.ProjectKeys}.projectId`, `${TableName.Membership}.scopeProjectId`);
        })
        .join(TableName.UserEncryptionKey, `${TableName.UserEncryptionKey}.userId`, `${TableName.Users}.id`)
        .join(
          db(TableName.UserEncryptionKey).as("senderKeys"),
          `${TableName.ProjectKeys}.senderId`,
          "senderKeys.userId"
        )
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .where(`${TableName.Membership}.scopeProjectId`, projectId)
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

  // The member's newest copy of the project key and the password-wrapped private key that opens it. Returns nothing
  // for a user who is not a current member or holds no copy.
  const findMemberPasswordKey = async (projectId: string, userId: string): Promise<TMemberPasswordKey | undefined> => {
    try {
      const row: unknown = await db(TableName.Membership)
        .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
        .join(TableName.ProjectKeys, (qb) => {
          void qb
            .on(`${TableName.ProjectKeys}.receiverId`, `${TableName.Users}.id`)
            .andOn(`${TableName.ProjectKeys}.projectId`, `${TableName.Membership}.scopeProjectId`);
        })
        .join(TableName.UserEncryptionKey, `${TableName.UserEncryptionKey}.userId`, `${TableName.Users}.id`)
        .leftJoin(
          db(TableName.UserEncryptionKey).as("senderKeys"),
          `${TableName.ProjectKeys}.senderId`,
          "senderKeys.userId"
        )
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .where(`${TableName.Membership}.scopeProjectId`, projectId)
        .where(`${TableName.Users}.id`, userId)
        .where(`${TableName.Users}.isGhost`, false)
        .select(
          db.ref("encryptedKey").withSchema(TableName.ProjectKeys).as("encryptedProjectKey"),
          db.ref("nonce").withSchema(TableName.ProjectKeys).as("projectKeyNonce"),
          db.ref("publicKey").withSchema("senderKeys").as("senderPublicKey"),
          db.ref("protectedKey").withSchema(TableName.UserEncryptionKey),
          db.ref("protectedKeyIV").withSchema(TableName.UserEncryptionKey),
          db.ref("protectedKeyTag").withSchema(TableName.UserEncryptionKey),
          db.ref("encryptedPrivateKey").withSchema(TableName.UserEncryptionKey),
          db.ref("iv").withSchema(TableName.UserEncryptionKey),
          db.ref("tag").withSchema(TableName.UserEncryptionKey),
          db.ref("salt").withSchema(TableName.UserEncryptionKey),
          db.ref("encryptionVersion").withSchema(TableName.UserEncryptionKey)
        )
        .orderBy(`${TableName.ProjectKeys}.createdAt`, "desc")
        .first();
      return row as TMemberPasswordKey | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindMemberPasswordKey" });
    }
  };

  // Legacy projects the server can move by itself (scenario C), in id order after the cursor. A project with no
  // secrets needs no key; any other needs an active bot holding the project key or a current member whose private
  // key the server stored. A project an older upgrade is still running on is left alone.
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
        .where((qb) => {
          void qb
            .whereNull(`${TableName.Project}.upgradeStatus`)
            .orWhere(`${TableName.Project}.upgradeStatus`, ProjectUpgradeStatus.Failed);
        })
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
              .whereRaw(`"${TableName.ProjectBot}"."projectId" = "${TableName.Project}"."id"`)
              .where(`${TableName.ProjectBot}.isActive`, true)
              .whereNotNull(`${TableName.ProjectBot}.encryptedProjectKey`)
              .whereNotNull(`${TableName.ProjectBot}.encryptedProjectKeyNonce`)
              .select(db.raw("1"))
          )
          .orWhereExists(
            db(TableName.Membership)
              .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
              .join(TableName.ProjectKeys, (jq) => {
                void jq
                  .on(`${TableName.ProjectKeys}.receiverId`, `${TableName.Users}.id`)
                  .andOn(`${TableName.ProjectKeys}.projectId`, `${TableName.Membership}.scopeProjectId`);
              })
              .join(TableName.UserEncryptionKey, `${TableName.UserEncryptionKey}.userId`, `${TableName.Users}.id`)
              .where(`${TableName.Membership}.scope`, AccessScope.Project)
              .whereRaw(`"${TableName.Membership}"."scopeProjectId" = "${TableName.Project}"."id"`)
              .where(`${TableName.Users}.isGhost`, false)
              .whereNotNull(`${TableName.UserEncryptionKey}.serverEncryptedPrivateKey`)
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
    findLegacySecretTags,
    findLegacySecretVersionTags,
    findIntegrationAuths,
    lockLegacySecrets,
    findLegacyRowStamps,
    countV3Rows,
    findServerHeldMemberKeys,
    findMemberPasswordKey,
    findAutoMigrationCandidates
  };
};
