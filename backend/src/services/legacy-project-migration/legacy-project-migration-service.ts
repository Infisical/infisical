import { Knex } from "knex";

import {
  ProjectType,
  ProjectUpgradeStatus,
  ProjectVersion,
  TIntegrationAuths,
  TIntegrationAuthsInsert,
  TProjects,
  TSecrets,
  TSecretsV2Insert,
  TSecretVersions,
  TSecretVersionsV2Insert
} from "@app/db/schemas";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { BadRequestError, ConflictError, InternalServerError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { TIntegrationAuthDALFactory } from "../integration-auth/integration-auth-dal";
import { TProjectBotDALFactory } from "../project-bot/project-bot-dal";
import { TProjectDALFactory } from "../project/project-dal";
import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretTagDALFactory } from "../secret-tag/secret-tag-dal";
import { getAllSecretReferences } from "../secret-v2-bridge/secret-reference-fns";
import { TSecretV2BridgeDALFactory } from "../secret-v2-bridge/secret-v2-bridge-dal";
import { TSecretWriteCiphers } from "../secret-v2-bridge/secret-v2-bridge-types";
import { TSecretVersionV2DALFactory } from "../secret-v2-bridge/secret-version-dal";
import { TSecretVersionV2TagDALFactory } from "../secret-v2-bridge/secret-version-tag-dal";
import { prepareSecretWriteCiphers } from "../secret-v2-bridge/secret-write-cipher-fns";
import { TLegacyProjectMigrationDALFactory } from "./legacy-project-migration-dal";
import {
  areLegacyRowStampsEqual,
  decryptLegacyIntegrationCredentials,
  decryptLegacySecretFields,
  decryptWithLegacyProjectKey,
  findUpgradeProblems,
  getProjectKeyFromBot,
  getProjectKeyFromServerHeldMemberKey,
  hasLegacyIntegrationCredentials,
  toLegacyRowStamps
} from "./legacy-project-migration-fns";
import {
  LegacyProjectKeySource,
  LegacyProjectVerificationTable,
  TLegacyProjectMigrationResult,
  TLegacyProjectVerificationResult,
  TMigrateLegacyProjectDTO
} from "./legacy-project-migration-types";

type TDecryptedFields = ReturnType<typeof decryptLegacySecretFields>;

// The rows keep their legacy ids and timestamps, which the generated insert types leave out.
type TPreserved = { id: string; createdAt: Date; updatedAt: Date };
type TV3Rows = {
  secrets: (TSecretsV2Insert & TPreserved)[];
  references: Parameters<TSecretV2BridgeDALFactory["upsertSecretReferences"]>[0];
  versions: (TSecretVersionsV2Insert & TPreserved)[];
  integrationAuths: (TIntegrationAuthsInsert & TPreserved)[];
};

// The transaction holds the project's folder and secret locks, so a legacy write that arrives meanwhile waits for it.
// These bound both sides: the migration gives up rather than queue behind a long write, and no single insert can
// hold the locks for long.
const LOCK_TIMEOUT_MS = 10 * 1000;
const STATEMENT_TIMEOUT_MS = 60 * 1000;

type TLegacyProjectMigrationServiceFactoryDep = {
  legacyProjectMigrationDAL: TLegacyProjectMigrationDALFactory;
  projectDAL: Pick<TProjectDALFactory, "updateById" | "transaction">;
  projectBotDAL: Pick<TProjectBotDALFactory, "findOne">;
  folderDAL: Pick<TSecretFolderDALFactory, "lockFoldersForUpdate">;
  secretV2BridgeDAL: Pick<
    TSecretV2BridgeDALFactory,
    "batchInsert" | "upsertSecretReferences" | "invalidateSecretCacheByProjectId"
  >;
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "batchInsert">;
  secretTagDAL: Pick<TSecretTagDALFactory, "saveTagsToSecretV2">;
  secretVersionTagV2BridgeDAL: Pick<TSecretVersionV2TagDALFactory, "batchInsert">;
  integrationAuthDAL: Pick<TIntegrationAuthDALFactory, "upsert">;
  kmsDataKeyService: TKmsDataKeyService;
};

export type TLegacyProjectMigrationServiceFactory = ReturnType<typeof legacyProjectMigrationServiceFactory>;

class DryRunRollback extends Error {}

const canDecrypt = (sample: TSecrets, projectKey: string) => {
  try {
    decryptWithLegacyProjectKey(
      { ciphertext: sample.secretKeyCiphertext, iv: sample.secretKeyIV, tag: sample.secretKeyTag },
      projectKey
    );
    return true;
  } catch {
    return false;
  }
};

export const legacyProjectMigrationServiceFactory = ({
  legacyProjectMigrationDAL,
  projectDAL,
  projectBotDAL,
  folderDAL,
  secretV2BridgeDAL,
  secretVersionV2BridgeDAL,
  secretTagDAL,
  secretVersionTagV2BridgeDAL,
  integrationAuthDAL,
  kmsDataKeyService
}: TLegacyProjectMigrationServiceFactoryDep) => {
  // Tries every key the server can open by itself and keeps the first that decrypts the project's secrets: a bot or a
  // member key can unwrap cleanly and still be stale.
  const $getKeyHeldByServer = async (project: TProjects, sample: TSecrets) => {
    const attempts: { source: LegacyProjectKeySource; unwrap: () => string | undefined }[] = [];

    const bot = await projectBotDAL.findOne({ projectId: project.id });
    if (bot) attempts.push({ source: LegacyProjectKeySource.ProjectBot, unwrap: () => getProjectKeyFromBot(bot) });

    const memberKeys = await legacyProjectMigrationDAL.findServerHeldMemberKeys(project.id);
    memberKeys.forEach((memberKey) =>
      attempts.push({
        source: LegacyProjectKeySource.ServerHeldMemberKey,
        unwrap: () => getProjectKeyFromServerHeldMemberKey(project.id, memberKey)
      })
    );

    for (const attempt of attempts) {
      try {
        const projectKey = attempt.unwrap();
        if (projectKey && canDecrypt(sample, projectKey)) return { projectKey, keySource: attempt.source };
      } catch (error) {
        logger.warn(
          { err: error },
          `LegacyProjectMigration: a stored key did not open the project [projectId=${project.id}] [keySource=${attempt.source}]`
        );
      }
    }
    return undefined;
  };

  // Everything is decrypted before anything is re-encrypted, so a failure here always means the project key, never KMS.
  const $decryptProject = (
    project: TProjects,
    projectKey: string,
    {
      secrets,
      versions,
      integrationAuths
    }: { secrets: TSecrets[]; versions: TSecretVersions[]; integrationAuths: TIntegrationAuths[] }
  ) => {
    try {
      return {
        secrets: secrets.map((row) => ({ row, ...decryptLegacySecretFields(row, projectKey) })),
        versions: versions.map((row) => ({ row, ...decryptLegacySecretFields(row, projectKey) })),
        integrationAuths: integrationAuths
          .filter(hasLegacyIntegrationCredentials)
          .map((row) => ({ row, ...decryptLegacyIntegrationCredentials(row, projectKey) }))
      };
    } catch (error) {
      logger.error(error, `LegacyProjectMigration: failed to decrypt the project's data [projectId=${project.id}]`);
      throw new InternalServerError({
        message: `Project '${project.name}' couldn't be upgraded because some of its secrets, their history or its integration credentials can't be decrypted with the project's key. Contact support.`,
        error
      });
    }
  };

  const $encryptForV3 = async (
    decrypted: ReturnType<typeof $decryptProject>,
    ciphers: TSecretWriteCiphers
  ): Promise<TV3Rows> => {
    const encrypt = (text: string) => ciphers.secretManager.encryptor({ plainText: Buffer.from(text) }).cipherTextBlob;
    const sharedFields = ({ row, key, value, comment }: { row: TSecrets | TSecretVersions } & TDecryptedFields) => ({
      id: row.id,
      version: row.version,
      type: row.type,
      key,
      encryptedValue: encrypt(value),
      encryptedComment: comment ? encrypt(comment) : null,
      reminderNote: row.secretReminderNote,
      reminderRepeatDays: row.secretReminderRepeatDays,
      skipMultilineEncoding: row.skipMultilineEncoding,
      metadata: row.metadata,
      userId: row.userId,
      folderId: row.folderId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    });

    const secrets: TV3Rows["secrets"] = await Promise.all(
      decrypted.secrets.map(async (secret) => {
        const blindIndexes = secret.value
          ? await ciphers.blindIndexer.generateBlindIndexes(Buffer.from(secret.value))
          : null;
        return {
          ...sharedFields(secret),
          secretValueBlindIndex: blindIndexes?.secretValueBlindIndex ?? null,
          secretValueOrgBlindIndex: blindIndexes?.secretValueOrgBlindIndex ?? null
        };
      })
    );

    return {
      secrets,
      references: decrypted.secrets.map(({ row, value }) => ({
        secretId: row.id,
        references: getAllSecretReferences(value).nestedReferences
      })),
      versions: decrypted.versions.map((version) => ({
        ...sharedFields(version),
        secretId: version.row.secretId,
        isRedacted: false
      })),
      integrationAuths: decrypted.integrationAuths.map(({ row, access, accessId, refresh, awsAssumeIamRoleArn }) => ({
        ...row,
        encryptedAccess: access ? encrypt(access) : null,
        encryptedAccessId: accessId ? encrypt(accessId) : null,
        encryptedRefresh: refresh ? encrypt(refresh) : null,
        encryptedAwsAssumeIamRoleArn: awsAssumeIamRoleArn ? encrypt(awsAssumeIamRoleArn) : null
      }))
    };
  };

  const migrateProject = async ({
    projectId,
    dryRun
  }: TMigrateLegacyProjectDTO): Promise<TLegacyProjectMigrationResult> => {
    const project = await legacyProjectMigrationDAL.findProject(projectId);
    if (!project || project.deleteAfter) {
      throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });
    }
    if (project.type !== ProjectType.SecretManager) {
      throw new BadRequestError({ message: `Project '${project.name}' is not a Secrets Management project` });
    }
    if (project.version === ProjectVersion.V3) {
      throw new BadRequestError({ message: `Project '${project.name}' has already been upgraded` });
    }
    if (project.upgradeStatus === ProjectUpgradeStatus.InProgress) {
      throw new ConflictError({ message: `Project '${project.name}' is already being upgraded. Try again later.` });
    }

    const folders = await legacyProjectMigrationDAL.findProjectFolders(projectId);
    const folderIds = folders.map(({ id }) => id);

    const [secrets, versions, secretTags, versionTags, integrationAuths] = await Promise.all([
      legacyProjectMigrationDAL.findLegacySecrets(folderIds),
      legacyProjectMigrationDAL.findLegacySecretVersions(folderIds),
      legacyProjectMigrationDAL.findLegacySecretTags(folderIds),
      legacyProjectMigrationDAL.findLegacySecretVersionTags(folderIds),
      legacyProjectMigrationDAL.findIntegrationAuths(projectId)
    ]);
    const readStamps = toLegacyRowStamps({
      secrets,
      versionIds: versions.map(({ id }) => id),
      integrationAuths
    });

    // A project with no secrets needs no key: the versions left are of deleted secrets, which no current member
    // can necessarily decrypt, so they are dropped rather than block the move.
    let projectKey: string | undefined;
    let keySource = LegacyProjectKeySource.None;
    if (secrets.length) {
      const serverKey = await $getKeyHeldByServer(project, secrets[0]);
      if (!serverKey) {
        throw new BadRequestError({
          message: `Project '${project.name}' can't be unlocked by the server. A member who holds its key has to recover it with their password.`
        });
      }
      ({ projectKey, keySource } = serverKey);
    }

    const decrypted = projectKey
      ? $decryptProject(project, projectKey, { secrets, versions, integrationAuths })
      : { secrets: [], versions: [], integrationAuths: [] };
    const ciphers = await prepareSecretWriteCiphers({ kmsDataKeyService, projectId, orgId: project.orgId });
    const {
      secrets: secretRows,
      references,
      versions: versionRows,
      integrationAuths: integrationAuthRows
    } = await $encryptForV3(decrypted, ciphers);

    const migratedVersionIds = new Set(versionRows.map(({ id }) => id));
    const secretTagRows = secretTags.map((tag) => ({ secrets_v2Id: tag.secretsId, secret_tagsId: tag.secret_tagsId }));
    const versionTagRows = versionTags
      .filter((tag) => migratedVersionIds.has(tag.secret_versionsId))
      .map((tag) => ({ secret_versions_v2Id: tag.secret_versionsId, secret_tagsId: tag.secret_tagsId }));

    const result: TLegacyProjectMigrationResult = {
      projectId,
      orgId: project.orgId,
      fromVersion: project.version,
      dryRun,
      keySource,
      secrets: secretRows.length,
      secretVersions: versionRows.length,
      droppedSecretVersions: versions.length - versionRows.length,
      integrationAuths: integrationAuthRows.length,
      skippedIntegrationAuths: projectKey ? 0 : integrationAuths.filter(hasLegacyIntegrationCredentials).length
    };

    const $writeInTransaction = async (tx: Knex) => {
      await tx.raw(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`);
      await tx.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);

      const locked = await legacyProjectMigrationDAL.lockProject(projectId, tx);
      if (!locked || locked.deleteAfter) {
        throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });
      }
      if (locked.version === ProjectVersion.V3) {
        throw new ConflictError({ message: `Project '${project.name}' was upgraded while this upgrade was running` });
      }

      const lockedFolders = await legacyProjectMigrationDAL.findProjectFolders(projectId, tx);
      await folderDAL.lockFoldersForUpdate(
        lockedFolders.map(({ id }) => id),
        tx
      );
      await legacyProjectMigrationDAL.lockLegacySecrets(folderIds, tx);

      const lockedStamps = await legacyProjectMigrationDAL.findLegacyRowStamps(projectId, folderIds, tx);
      const foldersChanged =
        lockedFolders.length !== folderIds.length || lockedFolders.some(({ id }, i) => id !== folderIds[i]);
      if (foldersChanged || !areLegacyRowStampsEqual(readStamps, lockedStamps)) {
        throw new ConflictError({
          message: `Project '${project.name}' changed while it was being upgraded. Try again.`
        });
      }

      const existing = await legacyProjectMigrationDAL.countV3Rows(folderIds, tx);
      if (existing.secrets || existing.versions) {
        throw new InternalServerError({
          message: `Project '${project.name}' already holds ${existing.secrets} upgraded secrets and ${existing.versions} upgraded secret versions from an earlier attempt, so it can't be upgraded again. Contact support.`
        });
      }

      if (secretRows.length) await secretV2BridgeDAL.batchInsert(secretRows, tx);
      if (versionRows.length) await secretVersionV2BridgeDAL.batchInsert(versionRows, tx);
      if (secretTagRows.length) await secretTagDAL.saveTagsToSecretV2(secretTagRows, tx);
      if (versionTagRows.length) await secretVersionTagV2BridgeDAL.batchInsert(versionTagRows, tx);
      await secretV2BridgeDAL.upsertSecretReferences(references, tx);
      if (integrationAuthRows.length) {
        await integrationAuthDAL.upsert(integrationAuthRows, "id", tx, [
          "encryptedAccess",
          "encryptedAccessId",
          "encryptedRefresh",
          "encryptedAwsAssumeIamRoleArn"
        ]);
      }

      const written = await legacyProjectMigrationDAL.countV3Rows(folderIds, tx);
      if (written.secrets !== secretRows.length || written.versions !== versionRows.length) {
        throw new InternalServerError({
          message: `Project '${project.name}' couldn't be upgraded: expected ${secretRows.length} secrets and ${versionRows.length} versions after the copy, found ${written.secrets} and ${written.versions}. Contact support.`
        });
      }

      // Value digests are written for every secret above, so the project starts out searchable by value.
      await projectDAL.updateById(
        projectId,
        { version: ProjectVersion.V3, upgradeStatus: null, secretBlindIndexEnabled: true },
        tx
      );

      if (dryRun) throw new DryRunRollback();
    };

    try {
      await projectDAL.transaction($writeInTransaction);
    } catch (error) {
      if (error instanceof DryRunRollback) return result;
      throw error;
    }

    await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId).catch((error) => {
      logger.error(error, `LegacyProjectMigration: failed to clear the secret cache [projectId=${projectId}]`);
    });
    return result;
  };

  // Decrypts every upgraded secret, secret version and integration credential through the project's KMS key, the way
  // the API reads them, and compares each with its legacy row, which the upgrade leaves in place. Reports which rows
  // are wrong, never their values.
  const verifyMigratedProject = async (projectId: string): Promise<TLegacyProjectVerificationResult> => {
    const project = await legacyProjectMigrationDAL.findProject(projectId);
    if (!project) {
      throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });
    }
    if (project.version !== ProjectVersion.V3) {
      throw new BadRequestError({
        message: `Project '${project.name}' hasn't been upgraded, so there's nothing to verify`
      });
    }

    const folderIds = (await legacyProjectMigrationDAL.findProjectFolders(projectId)).map(({ id }) => id);
    const [secrets, versions, integrationAuths, upgradedSecrets, upgradedVersions] = await Promise.all([
      legacyProjectMigrationDAL.findLegacySecrets(folderIds),
      legacyProjectMigrationDAL.findLegacySecretVersions(folderIds),
      legacyProjectMigrationDAL.findIntegrationAuths(projectId),
      legacyProjectMigrationDAL.findUpgradedSecrets(folderIds),
      legacyProjectMigrationDAL.findUpgradedSecretVersions(folderIds)
    ]);

    // A project without secrets moved without a key: its version history was dropped and its integration
    // credentials stayed unreadable, so there is nothing legacy to compare against.
    let expected: ReturnType<typeof $decryptProject> = { secrets: [], versions: [], integrationAuths: [] };
    if (secrets.length) {
      const serverKey = await $getKeyHeldByServer(project, secrets[0]);
      if (!serverKey) {
        throw new BadRequestError({
          message: `Project '${project.name}' can't be unlocked by the server, so its upgraded secrets can't be compared with the legacy ones`
        });
      }
      expected = $decryptProject(project, serverKey.projectKey, { secrets, versions, integrationAuths });
    }

    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    const decrypt = (cipherTextBlob?: Buffer | null) =>
      cipherTextBlob ? decryptor({ cipherTextBlob }).toString() : "";
    const secretFields = ({ row, key, value, comment }: { row: { id: string } } & TDecryptedFields) => ({
      id: row.id,
      fields: { key, value, comment }
    });
    const readUpgradedSecret = (row: (typeof upgradedSecrets)[number]) => ({
      key: row.key,
      value: decrypt(row.encryptedValue),
      comment: decrypt(row.encryptedComment)
    });
    const upgradedAuths = secrets.length ? integrationAuths.filter(hasLegacyIntegrationCredentials) : [];

    const problems = [
      ...findUpgradeProblems({
        table: LegacyProjectVerificationTable.Secrets,
        expected: expected.secrets.map(secretFields),
        upgraded: upgradedSecrets,
        read: readUpgradedSecret
      }),
      ...findUpgradeProblems({
        table: LegacyProjectVerificationTable.SecretVersions,
        expected: expected.versions.map(secretFields),
        upgraded: upgradedVersions,
        read: readUpgradedSecret
      }),
      ...findUpgradeProblems({
        table: LegacyProjectVerificationTable.IntegrationAuths,
        expected: expected.integrationAuths.map(({ row, access, accessId, refresh, awsAssumeIamRoleArn }) => ({
          id: row.id,
          fields: {
            access: access ?? "",
            accessId: accessId ?? "",
            refresh: refresh ?? "",
            awsAssumeIamRoleArn: awsAssumeIamRoleArn ?? ""
          }
        })),
        upgraded: upgradedAuths,
        read: (row) => ({
          access: decrypt(row.encryptedAccess),
          accessId: decrypt(row.encryptedAccessId),
          refresh: decrypt(row.encryptedRefresh),
          awsAssumeIamRoleArn: decrypt(row.encryptedAwsAssumeIamRoleArn)
        })
      })
    ];

    return {
      projectId,
      orgId: project.orgId,
      secrets: upgradedSecrets.length,
      secretVersions: upgradedVersions.length,
      integrationAuths: upgradedAuths.length,
      problems
    };
  };

  return { migrateProject, verifyMigratedProject };
};
