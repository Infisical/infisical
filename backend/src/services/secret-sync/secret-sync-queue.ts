import { AxiosError, isAxiosError } from "axios";
import { Job } from "bullmq";
import { randomUUID } from "crypto";
import { Knex } from "knex";

import { SecretType } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TAlertLifecycleService } from "@app/domains/platform/alerting/ce/module";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { TInAppNotificationService, NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  SecretsChatNotificationType,
  TSecretsChatNotificationService
} from "@app/domains/secrets-manager/secrets/ce/module";
import { EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { BadRequestError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import {
  highCardinalityMeter,
  recordSecretSyncOutcomeMetric,
  recordSecretSyncStatusChangeMetric
} from "@app/lib/telemetry/metrics";
import { isUuidV4 } from "@app/lib/validator";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";
import { SecretNameSchema } from "@app/server/lib/schemas";
import { decryptAppConnectionCredentials } from "@app/services/app-connection/app-connection-fns";
import { findProjectAdminUserIds } from "@app/services/membership/org-access-fns";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectBotDALFactory } from "@app/services/project-bot/project-bot-dal";
import { TProjectEnvDALFactory } from "@app/services/project-env/project-env-dal";
import { TProjectFolderGrantDALFactory } from "@app/services/project-folder-grant/project-folder-grant-dal";
import { TProjectMembershipDALFactory } from "@app/services/project-membership/project-membership-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TResourceMetadataDALFactory } from "@app/services/resource-metadata/resource-metadata-dal";
import { TSecretBlindIndexDALFactory } from "@app/services/secret-blind-index/secret-blind-index-dal";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";
import { TPinnedImportReader } from "@app/services/secret-import-version/secret-import-version-fns";
import { TSecretImportDALFactory } from "@app/services/secret-import/secret-import-dal";
import { resolveAzureKeyVaultImportedSecretKey } from "@app/services/secret-sync/azure-key-vault/azure-key-vault-secret-name";
import { TSecretSyncDALFactory } from "@app/services/secret-sync/secret-sync-dal";
import {
  SecretSync,
  SecretSyncImportBehavior,
  SecretSyncInitialSyncBehavior
} from "@app/services/secret-sync/secret-sync-enums";
import { SecretSyncError } from "@app/services/secret-sync/secret-sync-errors";
import { emitSecretSyncFailed, SECRET_SYNC_RESOURCE_TYPE } from "@app/services/secret-sync/secret-sync-events";
import { enterpriseSyncCheck, parseSyncErrorMessage, SecretSyncFns } from "@app/services/secret-sync/secret-sync-fns";
import { SECRET_SYNC_DAILY_RETRY_DESTINATIONS, SECRET_SYNC_NAME_MAP } from "@app/services/secret-sync/secret-sync-maps";
import { buildSyncPayload, getAncestorPaths } from "@app/services/secret-sync/secret-sync-recursive-fns";
import {
  SecretSyncAction,
  SecretSyncStatus,
  TQueueSecretSyncImportSecretsByIdDTO,
  TQueueSecretSyncRemoveSecretsByIdDTO,
  TQueueSecretSyncsByPathDTO,
  TQueueSecretSyncSyncSecretsByIdDTO,
  TQueueSendSecretSyncActionFailedNotificationsDTO,
  TSecretMap,
  TSecretSync,
  TSecretSyncImportSecretsDTO,
  TSecretSyncRaw,
  TSecretSyncRemoveSecretsDTO,
  TSecretSyncSyncSecretsDTO,
  TSecretSyncWithCredentials,
  TExtendSyncLockForWait,
  TSendSecretSyncFailedNotificationsJobDTO,
  TSyncSecretsResult
} from "@app/services/secret-sync/secret-sync-types";
import { TSecretTagDALFactory } from "@app/services/secret-tag/secret-tag-dal";
import {
  assertSecretReferencesWithinLimit,
  expandSecretReferencesFactory
} from "@app/services/secret-v2-bridge/secret-reference-fns";
import { TSecretV2BridgeDALFactory } from "@app/services/secret-v2-bridge/secret-v2-bridge-dal";
import { TSecretVersionV2DALFactory } from "@app/services/secret-v2-bridge/secret-version-dal";
import { TSecretVersionV2TagDALFactory } from "@app/services/secret-v2-bridge/secret-version-tag-dal";
import { TSecretDALFactory } from "@app/services/secret/secret-dal";
import { createManySecretsRawFnFactory, updateManySecretsRawFnFactory } from "@app/services/secret/secret-fns";
import { TSecretVersionDALFactory } from "@app/services/secret/secret-version-dal";
import { TSecretVersionTagDALFactory } from "@app/services/secret/secret-version-tag-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TAppConnectionDALFactory } from "../app-connection/app-connection-dal";
import { TFolderCommitServiceFactory } from "../folder-commit/folder-commit-service";
import { TGitHubAppDALFactory } from "../github-app/github-app-dal";

const ORPHAN_REAP_BATCH_SIZE = 500;
const MAX_ORPHAN_REAP_BATCHES = 20;

const DEFAULT_SECRET_SYNC_RETRY_CONFIG = {
  attempts: 5,
  backoff: { type: "exponential" as const, delay: 3000 }
};

export type TSecretSyncQueueFactory = ReturnType<typeof secretSyncQueueFactory>;

type TSecretSyncQueueFactoryDep = {
  queueService: Pick<TQueueServiceFactory, "queue" | "start">;
  cronJob: TCronJobFactory;
  kmsDataKeyService: TKmsDataKeyService;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "update" | "updateById">;
  keyStore: Pick<TKeyStoreFactory, "acquireLock" | "incrementByAndRefreshExpiryIfUnderLimit" | "decrementByOrDelete">;
  gitHubAppDAL: Pick<TGitHubAppDALFactory, "findOne">;
  instanceConfigService: TInstanceConfigService;
  folderDAL: TSecretFolderDALFactory;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "findOne">;
  secretV2BridgeDAL: Pick<
    TSecretV2BridgeDALFactory,
    | "findByFolderId"
    | "findByFolderIds"
    | "find"
    | "insertMany"
    | "upsertSecretReferences"
    | "sumSecretBytesInFolder"
    | "findBySecretKeys"
    | "bulkUpdate"
    | "deleteMany"
    | "invalidateSecretCacheByProjectId"
  >;
  secretImportDAL: Pick<TSecretImportDALFactory, "findByFolderIds" | "findByIds" | "findPinnedByFolderIds">;
  pinnedImportReader: TPinnedImportReader;
  secretSyncDAL: Pick<
    TSecretSyncDALFactory,
    | "findById"
    | "find"
    | "findConnectionId"
    | "findExistingIds"
    | "updateById"
    | "deleteById"
    | "update"
    | "updateAndReturnIds"
    | "transaction"
  >;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  projectMembershipDAL: Pick<TProjectMembershipDALFactory, "findAllProjectMembers">;
  projectDAL: TProjectDALFactory;
  projectBotDAL: TProjectBotDALFactory;
  secretDAL: TSecretDALFactory;
  secretVersionDAL: TSecretVersionDALFactory;
  secretBlindIndexDAL: TSecretBlindIndexDALFactory;
  secretTagDAL: TSecretTagDALFactory;
  secretVersionTagDAL: TSecretVersionTagDALFactory;
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "insertMany" | "findLatestVersionMany">;
  secretVersionTagV2BridgeDAL: Pick<TSecretVersionV2TagDALFactory, "insertMany">;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "insertMany" | "delete">;
  folderCommitService: Pick<TFolderCommitServiceFactory, "createCommit">;
  eventEmitter: TEventEmitter;
  alertLifecycleService: Pick<TAlertLifecycleService, "within" | "listResourceIds" | "deleteAlertsForDeletedResources">;
  licenseService: TLicenseService;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  secretsChatNotificationService: TSecretsChatNotificationService;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  projectFolderGrantDAL: Pick<TProjectFolderGrantDALFactory, "find">;
  orgDAL: Pick<TOrgDALFactory, "findOrgById" | "findMembership" | "findActorsWithActiveOrgAccess">;
  userDAL: Pick<TUserDALFactory, "find">;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
};

type SecretSyncActionJob = Job<
  TQueueSecretSyncSyncSecretsByIdDTO | TQueueSecretSyncImportSecretsByIdDTO | TQueueSecretSyncRemoveSecretsByIdDTO
>;

const JITTER_MS = 10 * 1000;
const REQUEUE_MS = 30 * 1000;
const REQUEUE_LIMIT = 120;
const CONNECTION_CONCURRENCY_LIMIT = 5;
const SECRET_SYNC_LOCK_DURATION_MS = 5 * 60 * 1000;
const CONNECTION_CONCURRENCY_TTL_SECONDS = (REQUEUE_MS * REQUEUE_LIMIT) / 1000 / 2;

const getRequeueDelay = (failureCount?: number) => {
  const jitter = Math.random() * JITTER_MS;
  if (!failureCount) return jitter;
  return REQUEUE_MS + jitter;
};

export const secretSyncQueueFactory = ({
  queueService,
  cronJob,
  kmsDataKeyService,
  appConnectionDAL,
  gitHubAppDAL,
  instanceConfigService,
  keyStore,
  folderDAL,
  projectEnvDAL,
  secretV2BridgeDAL,
  secretImportDAL,
  pinnedImportReader,
  secretSyncDAL,
  auditLogService,
  projectMembershipDAL,
  projectDAL,
  projectBotDAL,
  secretDAL,
  secretVersionDAL,
  secretBlindIndexDAL,
  secretTagDAL,
  secretVersionTagDAL,
  secretVersionV2BridgeDAL,
  secretVersionTagV2BridgeDAL,
  resourceMetadataDAL,
  folderCommitService,
  eventEmitter,
  alertLifecycleService,
  licenseService,
  gatewayConnectionService,
  gatewayRoutingService,
  inAppNotificationService,
  secretsChatNotificationService,
  telemetryService,
  projectFolderGrantDAL,
  orgDAL,
  userDAL,
  oidcIssuerService
}: TSecretSyncQueueFactoryDep) => {
  const appCfg = getConfig();

  const integrationMeter = highCardinalityMeter("SecretSyncs");
  const syncSecretsErrorHistogram = integrationMeter.createHistogram("secret_sync_sync_secrets_errors", {
    description: "Secret Sync - sync secrets errors",
    unit: "1"
  });
  const importSecretsErrorHistogram = integrationMeter.createHistogram("secret_sync_import_secrets_errors", {
    description: "Secret Sync - import secrets errors",
    unit: "1"
  });
  const removeSecretsErrorHistogram = integrationMeter.createHistogram("secret_sync_remove_secrets_errors", {
    description: "Secret Sync - remove secrets errors",
    unit: "1"
  });

  const $createManySecretsRawFn = createManySecretsRawFnFactory({
    projectDAL,
    projectBotDAL,
    secretDAL,
    secretVersionDAL,
    secretBlindIndexDAL,
    secretTagDAL,
    secretVersionTagDAL,
    folderDAL,
    kmsDataKeyService,
    secretVersionV2BridgeDAL,
    secretV2BridgeDAL,
    secretVersionTagV2BridgeDAL,
    resourceMetadataDAL,
    folderCommitService,
    eventEmitter
  });

  const $updateManySecretsRawFn = updateManySecretsRawFnFactory({
    projectDAL,
    projectBotDAL,
    secretDAL,
    secretVersionDAL,
    secretBlindIndexDAL,
    secretTagDAL,
    secretVersionTagDAL,
    folderDAL,
    kmsDataKeyService,
    secretVersionV2BridgeDAL,
    secretV2BridgeDAL,
    secretVersionTagV2BridgeDAL,
    resourceMetadataDAL,
    folderCommitService,
    eventEmitter
  });

  // INCR + cap check + EXPIRE happen atomically inside a Lua script. TTL is refreshed
  // only when a slot is actually claimed; failed probes (over-limit) and releases
  // never touch EXPIRE — so an orphaned counter from a worker that died mid-sync
  // can't have its expiry indefinitely shoved forward by subsequent admit attempts,
  // and ages out within CONNECTION_CONCURRENCY_TTL_SECONDS of the last successful
  // admit.
  const $tryAdmitConnectionConcurrency = async (connectionId: string) => {
    const key = KeyStorePrefixes.AppConnectionConcurrentJobs(connectionId);
    const count = await keyStore.incrementByAndRefreshExpiryIfUnderLimit(
      key,
      CONNECTION_CONCURRENCY_LIMIT,
      CONNECTION_CONCURRENCY_TTL_SECONDS
    );
    return count !== -1;
  };

  const $releaseConnectionConcurrency = async (connectionId: string) => {
    const key = KeyStorePrefixes.AppConnectionConcurrentJobs(connectionId);
    await keyStore.decrementByOrDelete(key);
  };

  const $getInfisicalSecrets = async (
    secretSync: TSecretSyncRaw | TSecretSyncWithCredentials,
    includeImports = true,
    keepUnexpandableSecretsByName = false
  ) => {
    const { projectId, folderId, environment, folder } = secretSync;

    if (!folderId || !environment || !folder)
      throw new SecretSyncError({
        message:
          "Invalid Secret Sync source configuration: folder no longer exists. Please update source environment and secret path.",
        shouldRetry: false
      });

    const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    const actorOrgId = secretSync.connection.orgId;

    const decryptSecretValue = (value?: Buffer | null) =>
      value ? secretManagerDecryptor({ cipherTextBlob: value }).toString() : "";

    const { expandSecretReferences } = expandSecretReferencesFactory({
      decryptSecretValue,
      secretDAL: secretV2BridgeDAL,
      folderDAL,
      projectId,
      canExpandValue: () => true,
      actorOrgId,
      orgDAL,
      projectFolderGrantDAL,
      projectDAL,
      kmsDataKeyService
    });

    return buildSyncPayload(
      {
        projectId,
        environment: environment.slug,
        sourcePath: folder.path,
        sourceFolderId: folderId,
        syncOptions: secretSync.syncOptions as TSecretSync["syncOptions"],
        includeAllSubFolders: secretSync.includeAllSubFolders,
        includeImports,
        keepUnexpandableSecretsByName
      },
      {
        folderDAL,
        projectEnvDAL,
        secretV2BridgeDAL,
        secretImportDAL,
        pinnedImportReader,
        expandSecretReferences,
        decryptSecretValue,
        fnSecretsV2FromImportsDeps: {
          projectFolderGrantDAL,
          actorOrgId,
          orgDAL,
          kmsDataKeyService
        }
      }
    );
  };

  const queueSecretSyncSyncSecretsById = async (payload: TQueueSecretSyncSyncSecretsByIdDTO) => {
    const { attempts, backoff } = DEFAULT_SECRET_SYNC_RETRY_CONFIG;
    return queueService.queue(QueueName.AppConnectionSecretSync, QueueJobs.SecretSyncSyncSecrets, payload, {
      delay: getRequeueDelay(payload.failedToAcquireLockCount),
      attempts,
      backoff,
      removeOnComplete: true,
      removeOnFail: true,
      deduplication: {
        id: `secret-sync-sync-secrets-${payload.syncId}`,
        keepLastIfActive: true
      }
    });
  };

  const queueSecretSyncImportSecretsById = async (payload: TQueueSecretSyncImportSecretsByIdDTO) =>
    queueService.queue(QueueName.AppConnectionSecretSync, QueueJobs.SecretSyncImportSecrets, payload, {
      attempts: 1,
      removeOnComplete: true,
      removeOnFail: true,

      jobId: randomUUID()
    });

  const queueSecretSyncRemoveSecretsById = async (payload: TQueueSecretSyncRemoveSecretsByIdDTO) =>
    queueService.queue(QueueName.AppConnectionSecretSync, QueueJobs.SecretSyncRemoveSecrets, payload, {
      attempts: 1,
      removeOnComplete: true,
      removeOnFail: true,
      jobId: randomUUID()
    });

  // Runs in the transaction that marks the sync failed, so the failure and its alert event commit together.
  const $emitSecretSyncFailed = (
    secretSync: Pick<
      TSecretSyncRaw,
      "id" | "projectId" | "connection" | "lastSyncMessage" | "lastImportMessage" | "lastRemoveMessage"
    >,
    action: SecretSyncAction,
    tx: Knex
  ) =>
    emitSecretSyncFailed(
      eventEmitter,
      {
        orgId: secretSync.connection.orgId,
        projectId: secretSync.projectId,
        syncId: secretSync.id,
        action,
        failureMessage: {
          [SecretSyncAction.SyncSecrets]: secretSync.lastSyncMessage,
          [SecretSyncAction.ImportSecrets]: secretSync.lastImportMessage,
          [SecretSyncAction.RemoveSecrets]: secretSync.lastRemoveMessage
        }[action],
        attemptedAt: new Date()
      },
      tx
    );

  const $queueSendSecretSyncFailedNotifications = async (payload: TQueueSendSecretSyncActionFailedNotificationsDTO) => {
    await queueService.queue(
      QueueName.AppConnectionSecretSync,
      QueueJobs.SecretSyncSendActionFailedNotifications,
      payload,
      {
        jobId: `secret-sync-${payload.secretSync.id}-failed-notifications`,
        attempts: 5,
        delay: 1000 * 60,
        backoff: {
          type: "exponential",
          delay: 3000
        },
        removeOnFail: true,
        removeOnComplete: true
      }
    );
  };

  const $importSecrets = async (
    secretSync: TSecretSyncWithCredentials,
    importBehavior: SecretSyncImportBehavior
  ): Promise<{ createdSecretKeys: string[]; updatedSecretKeys: string[]; skippedSecretKeys: string[] }> => {
    const {
      projectId,
      environment,
      folder,
      destination,
      connection: { orgId }
    } = secretSync;

    await enterpriseSyncCheck(
      licenseService,
      destination,
      orgId,
      "Failed to import secrets due to plan restriction. Upgrade plan to access enterprise secret syncs."
    );

    if (!environment || !folder)
      throw new Error(
        "Invalid Secret Sync source configuration: folder no longer exists. Please update source environment and secret path."
      );

    const importedSecrets = await SecretSyncFns.getSecrets(secretSync, {
      appConnectionDAL,
      gitHubAppDAL,
      instanceConfigService,
      kmsDataKeyService,
      gatewayConnectionService,
      gatewayRoutingService,
      oidcIssuerService
    });

    if (!Object.keys(importedSecrets).length)
      return { createdSecretKeys: [], updatedSecretKeys: [], skippedSecretKeys: [] };

    let invalidNameCount = 0;
    let errorMessage = "";

    for (const [key] of Object.entries(importedSecrets)) {
      const result = SecretNameSchema.safeParse(key);
      if (!result.success) {
        invalidNameCount += 1;
        if (errorMessage === "") errorMessage = result.error.issues[0]?.message;
      }
    }

    if (invalidNameCount > 0) {
      throw new SecretSyncError({
        message: `Found ${invalidNameCount} invalid secret name${invalidNameCount === 1 ? "" : "s"}. ${errorMessage}`,
        shouldRetry: false
      });
    }

    // Import behavior is never combined with including subfolders, so this payload always covers
    // exactly one folder. Comparison is against raw keys as returned by the destination
    // (already schema-stripped), so entries come from `secrets` rather than the schema-applying flatten().
    const payload = await $getInfisicalSecrets(secretSync, false);
    const secretMap: TSecretMap = Object.fromEntries(
      payload.secrets.map((entry) => [
        entry.key,
        { value: entry.value, id: entry.id, comment: entry.comment, secretMetadata: entry.secretMetadata }
      ])
    );

    const secretsToCreate: Parameters<typeof $createManySecretsRawFn>[0]["secrets"] = [];
    const secretsToUpdate: Parameters<typeof $updateManySecretsRawFn>[0]["secrets"] = [];
    const emptyValueSecretKeys: string[] = [];

    Object.entries(importedSecrets).forEach(([key, secretData]) => {
      const { value, comment = "", skipMultilineEncoding } = secretData;
      const importKey =
        destination === SecretSync.AzureKeyVault ? resolveAzureKeyVaultImportedSecretKey(key, secretMap) : key;

      const secret = {
        secretName: importKey,
        secretValue: value,
        type: SecretType.Shared,
        secretComment: comment,
        skipMultilineEncoding: skipMultilineEncoding ?? undefined
      };

      if (Object.hasOwn(secretMap, importKey)) {
        // Only update secrets if the source value is not empty
        if (value !== secretMap[importKey].value) {
          if (value) secretsToUpdate.push(secret);
          else emptyValueSecretKeys.push(importKey);
        }
      } else {
        secretsToCreate.push(secret);
      }
    });

    const secretsToWrite =
      importBehavior === SecretSyncImportBehavior.PrioritizeDestination
        ? [...secretsToCreate, ...secretsToUpdate]
        : secretsToCreate;
    try {
      assertSecretReferencesWithinLimit(
        secretsToWrite.map(({ secretName, secretValue }) => ({
          secretKey: secretName,
          secretValue
        }))
      );
    } catch (error) {
      if (error instanceof BadRequestError) {
        throw new SecretSyncError({ message: `Nothing was imported: ${error.message}`, shouldRetry: false });
      }
      throw error;
    }

    const isPrioritizeDestination = importBehavior === SecretSyncImportBehavior.PrioritizeDestination;
    const secretsToOverwrite = isPrioritizeDestination ? secretsToUpdate : [];
    const secretsToSkip = isPrioritizeDestination ? [] : secretsToUpdate;

    let hasCreatedSecrets = false;
    try {
      if (secretsToCreate.length) {
        await $createManySecretsRawFn({
          projectId,
          path: folder.path,
          environment: environment.slug,
          secrets: secretsToCreate
        });
        hasCreatedSecrets = true;
      }

      if (secretsToOverwrite.length) {
        await $updateManySecretsRawFn({
          projectId,
          path: folder.path,
          environment: environment.slug,
          secrets: secretsToOverwrite
        });
      }
    } catch (error) {
      if (hasCreatedSecrets) await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId);
      // The destination holds the same secrets on every attempt, so a size limit refusal would only repeat.
      if (error instanceof BadRequestError && error.name === "ResourceLimitExceeded") {
        throw new SecretSyncError({
          message: hasCreatedSecrets
            ? `New secrets were imported, but existing ones were not overwritten: ${error.message}`
            : `Nothing was imported: ${error.message}`,
          shouldRetry: false
        });
      }
      throw error;
    }

    if (secretsToOverwrite.length || secretsToCreate.length)
      await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId);

    return {
      createdSecretKeys: secretsToCreate.map((secret) => secret.secretName),
      updatedSecretKeys: secretsToOverwrite.map((secret) => secret.secretName),
      skippedSecretKeys: [...secretsToSkip.map((secret) => secret.secretName), ...emptyValueSecretKeys]
    };
  };

  const $handleSyncSecretsJob = async (
    job: TSecretSyncSyncSecretsDTO,
    secretSync: TSecretSyncRaw,
    extendLockForWait: TExtendSyncLockForWait
  ) => {
    const {
      data: { syncId, auditLogInfo }
    } = job;

    await enterpriseSyncCheck(
      licenseService,
      secretSync.destination as SecretSync,
      secretSync.connection.orgId,
      "Failed to sync secrets due to plan restriction. Upgrade plan to access enterprise secret syncs."
    );

    await secretSyncDAL.updateById(
      syncId,
      {
        syncStatus: SecretSyncStatus.Running
      },
      { includeFolderPath: false }
    );

    logger.info(
      `SecretSync Sync [syncId=${secretSync.id}] [destination=${secretSync.destination}] [projectId=${secretSync.projectId}] [folderId=${secretSync.folderId}] [connectionId=${secretSync.connectionId}]`
    );

    let isSynced = false;
    let syncMessage: string | null = null;
    let isFinalAttempt = job.attemptsStarted === job.opts.attempts;
    let syncResult: TSyncSecretsResult | undefined;

    try {
      const {
        connection: { orgId, encryptedCredentials, projectId }
      } = secretSync;

      const credentials = await decryptAppConnectionCredentials({
        orgId,
        encryptedCredentials,
        kmsDataKeyService,
        projectId
      });

      const secretSyncWithCredentials = {
        ...secretSync,
        connection: {
          ...secretSync.connection,
          credentials
        }
      } as TSecretSyncWithCredentials;

      const {
        lastSyncedAt,
        syncOptions: { initialSyncBehavior }
      } = secretSyncWithCredentials;

      let payload = await $getInfisicalSecrets(secretSync);

      if (!lastSyncedAt && initialSyncBehavior !== SecretSyncInitialSyncBehavior.OverwriteDestination) {
        await $importSecrets(
          secretSyncWithCredentials,
          initialSyncBehavior === SecretSyncInitialSyncBehavior.ImportPrioritizeSource
            ? SecretSyncImportBehavior.PrioritizeSource
            : SecretSyncImportBehavior.PrioritizeDestination
        );

        // $importSecrets writes directly to the source folder, so the payload built above is
        // stale. Re-read rather than merge in memory, since the payload is no longer a plain map.
        payload = await $getInfisicalSecrets(secretSync);
      }

      const result = await SecretSyncFns.syncSecrets(secretSyncWithCredentials, payload, {
        appConnectionDAL,
        gitHubAppDAL,
        instanceConfigService,
        kmsDataKeyService,
        gatewayConnectionService,
        gatewayRoutingService,
        oidcIssuerService,
        keyStore,
        extendLockForWait
      });

      syncResult = result ?? undefined;
      syncMessage = syncResult?.message ?? null;

      isSynced = true;
    } catch (err) {
      const axiosError = err instanceof SecretSyncError && isAxiosError(err.error) ? err.error : err;

      logger.error(
        isAxiosError(axiosError) ? axiosError.response?.data : err,
        `SecretSync Sync Error [syncId=${secretSync.id}] [destination=${secretSync.destination}] [projectId=${secretSync.projectId}] [folderId=${secretSync.folderId}] [connectionId=${secretSync.connectionId}]`
      );

      if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
        syncSecretsErrorHistogram.record(1, {
          version: 1,
          destination: secretSync.destination,
          syncId: secretSync.id,
          projectId: secretSync.projectId,
          type: err instanceof AxiosError ? "AxiosError" : err?.constructor?.name || "UnknownError",
          status: err instanceof AxiosError ? err.response?.status : undefined,
          name: err instanceof Error ? err.name : undefined
        });
      }

      syncMessage = parseSyncErrorMessage(err);

      if (err instanceof SecretSyncError && !err.shouldRetry) {
        isFinalAttempt = true;
      } else {
        // re-throw so job fails
        throw err;
      }
    } finally {
      const ranAt = new Date();
      const syncStatus = isSynced ? SecretSyncStatus.Succeeded : SecretSyncStatus.Failed;

      recordSecretSyncOutcomeMetric({
        destination: secretSync.destination,
        operation: "sync",
        outcome: isSynced ? "success" : "failure",
        attemptsExhausted: isFinalAttempt
      });

      await auditLogService.createAuditLog({
        projectId: secretSync.projectId,
        ...(auditLogInfo ?? {
          actor: {
            type: ActorType.PLATFORM,
            metadata: {}
          }
        }),
        event: {
          type: EventType.SECRET_SYNC_SYNC_SECRETS,
          metadata: {
            syncId: secretSync.id,
            syncOptions: secretSync.syncOptions,
            destination: secretSync.destination,
            destinationConfig: secretSync.destinationConfig,
            folderId: secretSync.folderId,
            connectionId: secretSync.connectionId,
            jobRanAt: ranAt,
            jobId: job.id!,
            syncStatus,
            syncMessage,
            createdSecretKeys: syncResult?.createdSecretKeys,
            updatedSecretKeys: syncResult?.updatedSecretKeys,
            deletedSecretKeys: syncResult?.deletedSecretKeys
          }
        }
      });

      if (isSynced || isFinalAttempt) {
        // lastSyncResult is written only here, so lock and admission failures cannot overwrite the provider's result.
        // The conditional update makes only the run that actually changes it report the change, whatever state this
        // job loaded before taking the lock. A sync that never succeeded (null) failing is a new misconfiguration, not
        // a breakage, so it is not counted.
        const isStatusChange =
          (
            await secretSyncDAL.update(
              {
                id: secretSync.id,
                lastSyncResult: isSynced ? SecretSyncStatus.Failed : SecretSyncStatus.Succeeded
              },
              { lastSyncResult: syncStatus }
            )
          ).length > 0;

        if (isStatusChange) {
          recordSecretSyncStatusChangeMetric({
            destination: secretSync.destination,
            newStatus: isSynced ? "healthy" : "failed"
          });
        }

        const updatedSecretSync = await secretSyncDAL.transaction(async (tx) => {
          const sync = await secretSyncDAL.updateById(
            secretSync.id,
            {
              syncStatus,
              lastSyncJobId: job.id,
              lastSyncMessage: syncMessage,
              lastSyncedAt: isSynced ? ranAt : undefined,
              lastSyncResult: syncStatus
            },
            { includeFolderPath: false, tx }
          );
          if (!isSynced) await $emitSecretSyncFailed(sync, SecretSyncAction.SyncSecrets, tx);
          return sync;
        });

        if (!isSynced) {
          void telemetryService
            .sendPostHogEvents({
              event: PostHogEventTypes.SecretSyncFailed,
              distinctId: `platform/${secretSync.projectId}`,
              organizationId: secretSync.connection.orgId,
              properties: {
                syncId: secretSync.id,
                syncDestination: secretSync.destination,
                projectId: secretSync.projectId
              }
            })
            .catch(() => {});

          await $queueSendSecretSyncFailedNotifications({
            secretSync: { ...updatedSecretSync, folder: secretSync.folder },
            action: SecretSyncAction.SyncSecrets,
            auditLogInfo
          });
        }
      }
    }

    logger.info("SecretSync Sync Job with ID %s Completed", job.id);
  };

  const $handleImportSecretsJob = async (job: TSecretSyncImportSecretsDTO, secretSync: TSecretSyncRaw) => {
    const {
      data: { syncId, auditLogInfo, importBehavior }
    } = job;

    await secretSyncDAL.update({ id: syncId }, { importStatus: SecretSyncStatus.Running });

    logger.info(
      `SecretSync Import [syncId=${secretSync.id}] [destination=${secretSync.destination}] [projectId=${secretSync.projectId}] [folderId=${secretSync.folderId}] [connectionId=${secretSync.connectionId}]`
    );

    let isSuccess = false;
    let importMessage: string | null = null;
    let importResult: Awaited<ReturnType<typeof $importSecrets>> | undefined;
    const isFinalAttempt = job.attemptsStarted === job.opts.attempts;

    try {
      const {
        connection: { orgId, encryptedCredentials, projectId }
      } = secretSync;

      const credentials = await decryptAppConnectionCredentials({
        orgId,
        encryptedCredentials,
        kmsDataKeyService,
        projectId
      });

      importResult = await $importSecrets(
        {
          ...secretSync,
          connection: {
            ...secretSync.connection,
            credentials
          }
        } as TSecretSyncWithCredentials,
        importBehavior
      );

      isSuccess = true;
    } catch (err) {
      logger.error(
        err,
        `SecretSync Import Error [syncId=${secretSync.id}] [destination=${secretSync.destination}] [projectId=${secretSync.projectId}] [folderId=${secretSync.folderId}] [connectionId=${secretSync.connectionId}]`
      );

      if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
        importSecretsErrorHistogram.record(1, {
          version: 1,
          destination: secretSync.destination,
          syncId: secretSync.id,
          projectId: secretSync.projectId,
          type: err instanceof AxiosError ? "AxiosError" : err?.constructor?.name || "UnknownError",
          status: err instanceof AxiosError ? err.response?.status : undefined,
          name: err instanceof Error ? err.name : undefined
        });
      }

      importMessage = parseSyncErrorMessage(err);

      // re-throw so job fails
      throw err;
    } finally {
      const ranAt = new Date();
      const importStatus = isSuccess ? SecretSyncStatus.Succeeded : SecretSyncStatus.Failed;

      recordSecretSyncOutcomeMetric({
        destination: secretSync.destination,
        operation: "import",
        outcome: isSuccess ? "success" : "failure",
        attemptsExhausted: isFinalAttempt
      });

      await auditLogService.createAuditLog({
        projectId: secretSync.projectId,
        ...(auditLogInfo ?? {
          actor: {
            type: ActorType.PLATFORM,
            metadata: {}
          }
        }),
        event: {
          type: EventType.SECRET_SYNC_IMPORT_SECRETS,
          metadata: {
            syncId: secretSync.id,
            syncOptions: secretSync.syncOptions,
            destination: secretSync.destination,
            destinationConfig: secretSync.destinationConfig,
            folderId: secretSync.folderId,
            connectionId: secretSync.connectionId,
            jobRanAt: ranAt,
            jobId: job.id!,
            environment: secretSync.environment?.slug ?? null,
            environmentName: secretSync.environment?.name ?? null,
            secretPath: secretSync.folder?.path ?? null,
            importStatus,
            importMessage,
            importBehavior,
            importedSecretCount: importResult
              ? importResult.createdSecretKeys.length + importResult.updatedSecretKeys.length
              : undefined,
            createdSecretKeys: importResult?.createdSecretKeys,
            updatedSecretKeys: importResult?.updatedSecretKeys,
            skippedSecretKeys: importResult?.skippedSecretKeys
          }
        }
      });

      if (isSuccess || isFinalAttempt) {
        const updatedSecretSync = await secretSyncDAL.transaction(async (tx) => {
          const sync = await secretSyncDAL.updateById(
            secretSync.id,
            {
              importStatus,
              lastImportJobId: job.id,
              lastImportMessage: importMessage,
              lastImportedAt: isSuccess ? ranAt : undefined
            },
            { includeFolderPath: false, tx }
          );
          if (!isSuccess) await $emitSecretSyncFailed(sync, SecretSyncAction.ImportSecrets, tx);
          return sync;
        });

        if (!isSuccess) {
          await $queueSendSecretSyncFailedNotifications({
            secretSync: { ...updatedSecretSync, folder: secretSync.folder },
            action: SecretSyncAction.ImportSecrets,
            auditLogInfo
          });
        }
      }
    }

    logger.info("SecretSync Import Job with ID %s Completed", job.id);
  };

  const $handleRemoveSecretsJob = async (
    job: TSecretSyncRemoveSecretsDTO,
    secretSync: TSecretSyncRaw,
    extendLockForWait: TExtendSyncLockForWait
  ) => {
    const {
      data: { syncId, auditLogInfo, deleteSyncOnComplete }
    } = job;

    await enterpriseSyncCheck(
      licenseService,
      secretSync.destination as SecretSync,
      secretSync.connection.orgId,
      "Failed to remove secrets due to plan restriction. Upgrade plan to access enterprise secret syncs."
    );

    await secretSyncDAL.updateById(
      syncId,
      {
        removeStatus: SecretSyncStatus.Running
      },
      { includeFolderPath: false }
    );

    logger.info(
      `SecretSync Remove [syncId=${secretSync.id}] [destination=${secretSync.destination}] [projectId=${secretSync.projectId}] [folderId=${secretSync.folderId}] [connectionId=${secretSync.connectionId}]`
    );

    let isSuccess = false;
    let removeMessage: string | null = null;
    const isFinalAttempt = job.attemptsStarted === job.opts.attempts;

    try {
      const {
        connection: { orgId, encryptedCredentials, projectId }
      } = secretSync;

      const credentials = await decryptAppConnectionCredentials({
        orgId,
        encryptedCredentials,
        kmsDataKeyService,
        projectId
      });

      // Removal only needs names, so a secret that can't be expanded is still removed rather than blocking cleanup.
      const payload = await $getInfisicalSecrets(secretSync, true, true);

      await SecretSyncFns.removeSecrets(
        {
          ...secretSync,
          connection: {
            ...secretSync.connection,
            credentials
          }
        } as TSecretSyncWithCredentials,
        // We don't care about duplicates when removing secrets: a duplicate name still maps to
        // the same destination key we're deleting either way.
        payload.tolerateConflicts(),
        {
          appConnectionDAL,
          gitHubAppDAL,
          instanceConfigService,
          kmsDataKeyService,
          gatewayConnectionService,
          gatewayRoutingService,
          oidcIssuerService,
          extendLockForWait
        }
      );

      isSuccess = true;
    } catch (err) {
      logger.error(
        err,
        `SecretSync Remove Error [syncId=${secretSync.id}] [destination=${secretSync.destination}] [projectId=${secretSync.projectId}] [folderId=${secretSync.folderId}] [connectionId=${secretSync.connectionId}]`
      );

      if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
        removeSecretsErrorHistogram.record(1, {
          version: 1,
          destination: secretSync.destination,
          syncId: secretSync.id,
          projectId: secretSync.projectId,
          type: err instanceof AxiosError ? "AxiosError" : err?.constructor?.name || "UnknownError",
          status: err instanceof AxiosError ? err.response?.status : undefined,
          name: err instanceof Error ? err.name : undefined
        });
      }

      removeMessage = parseSyncErrorMessage(err);

      // re-throw so job fails
      throw err;
    } finally {
      const ranAt = new Date();
      const removeStatus = isSuccess ? SecretSyncStatus.Succeeded : SecretSyncStatus.Failed;

      recordSecretSyncOutcomeMetric({
        destination: secretSync.destination,
        operation: "remove",
        outcome: isSuccess ? "success" : "failure",
        attemptsExhausted: isFinalAttempt
      });

      await auditLogService.createAuditLog({
        projectId: secretSync.projectId,
        ...(auditLogInfo ?? {
          actor: {
            type: ActorType.PLATFORM,
            metadata: {}
          }
        }),
        event: {
          type: EventType.SECRET_SYNC_REMOVE_SECRETS,
          metadata: {
            syncId: secretSync.id,
            syncOptions: secretSync.syncOptions,
            destination: secretSync.destination,
            destinationConfig: secretSync.destinationConfig,
            folderId: secretSync.folderId,
            connectionId: secretSync.connectionId,
            jobRanAt: ranAt,
            jobId: job.id!,
            removeStatus,
            removeMessage
          }
        }
      });

      if (isSuccess || isFinalAttempt) {
        if (isSuccess && deleteSyncOnComplete) {
          await secretSyncDAL.transaction(async (tx) => {
            await alertLifecycleService.within(sealKnexTransaction(tx)).deleteAlertsForDeletedResources({
              resourceType: SECRET_SYNC_RESOURCE_TYPE,
              resourceIds: [secretSync.id]
            });
            await secretSyncDAL.deleteById(secretSync.id, tx);
          });
        } else {
          const updatedSecretSync = await secretSyncDAL.transaction(async (tx) => {
            const sync = await secretSyncDAL.updateById(
              secretSync.id,
              {
                removeStatus,
                lastRemoveJobId: job.id,
                lastRemoveMessage: removeMessage,
                lastRemovedAt: isSuccess ? ranAt : undefined
              },
              { includeFolderPath: false, tx }
            );
            if (!isSuccess) await $emitSecretSyncFailed(sync, SecretSyncAction.RemoveSecrets, tx);
            return sync;
          });

          if (!isSuccess) {
            await $queueSendSecretSyncFailedNotifications({
              secretSync: { ...updatedSecretSync, folder: secretSync.folder },
              action: SecretSyncAction.RemoveSecrets,
              auditLogInfo
            });
          }
        }
      }
    }

    logger.info("SecretSync Remove Job with ID %s Completed", job.id);
  };

  const $sendSecretSyncFailedNotifications = async (job: TSendSecretSyncFailedNotificationsJobDTO) => {
    const {
      data: { secretSync, auditLogInfo, action }
    } = job;

    const { projectId, destination, name, folder, lastSyncMessage, lastRemoveMessage, lastImportMessage, environment } =
      secretSync;

    // findById hides projects pending deletion, whose syncs can still fail; skip rather than throw so the job
    // doesn't retry until its attempts run out.
    const project = await projectDAL.findById(projectId);
    if (!project) {
      logger.info(
        `SecretSync: project ${projectId} not found, skipping failed notifications [syncId=${secretSync.id}] [action=${action}]`
      );
      return;
    }

    const adminUserIds = await findProjectAdminUserIds(
      { projectMembershipDAL, orgDAL, userDAL },
      { orgId: project.orgId, projectId }
    );

    const triggeredByUserId =
      auditLogInfo && auditLogInfo.actor.type === ActorType.USER && auditLogInfo.actor.metadata.userId;

    // only notify triggering user if triggered by admin
    const recipientUserIds =
      triggeredByUserId && adminUserIds.has(triggeredByUserId) ? [triggeredByUserId] : [...adminUserIds];

    const syncDestination = SECRET_SYNC_NAME_MAP[destination as SecretSync];

    let actionLabel: string;
    let failureMessage: string | null | undefined;

    switch (action) {
      case SecretSyncAction.ImportSecrets:
        actionLabel = "Import";
        failureMessage = lastImportMessage;

        break;
      case SecretSyncAction.RemoveSecrets:
        actionLabel = "Remove";
        failureMessage = lastRemoveMessage;

        break;
      case SecretSyncAction.SyncSecrets:
      default:
        actionLabel = `Sync`;
        failureMessage = lastSyncMessage;
        break;
    }

    const baseProjectPath = `/organizations/${project.orgId}/projects/secret-management/${projectId}`;
    const overviewPath = `${baseProjectPath}/overview`;
    const syncPath = `${baseProjectPath}/integrations/secret-syncs/${destination}/${secretSync.id}`;

    const notifications = [
      secretsChatNotificationService.notify({
        projectId,
        notification: {
          type: SecretsChatNotificationType.SecretSyncError,
          payload: {
            syncName: name,
            syncDestination,
            failureMessage: failureMessage || "An unknown error occurred",
            syncUrl: `${appCfg.SITE_URL}${syncPath}`,
            syncActionLabel: actionLabel,
            environment: environment?.name || "-",
            secretPath: folder?.path || "-",
            projectName: project.name,
            projectPath: overviewPath
          }
        }
      }),
      inAppNotificationService.createUserNotifications(
        recipientUserIds.map((userId) => ({
          userId,
          orgId: project.orgId,
          type: NotificationType.SECRET_SYNC_FAILED,
          title: `Secret Sync Failed to ${actionLabel} Secrets`,
          body: `Your **${syncDestination}** sync **${name}** failed to complete${failureMessage ? `: \`${failureMessage}\`` : ""}`,
          link: syncPath
        }))
      )
    ];

    await Promise.allSettled(notifications);
  };

  // Takes a path rather than a folder, so it serves a write inside a folder and the deletion of the
  // folder itself. The path need not still exist: the only thing the folder is needed for is the
  // sync rooted exactly on it, and a deleted folder has no such sync left to find, because
  // secret_syncs.folderId is SET NULL by its foreign key.
  const queueSecretSyncsSyncSecretsByPath = async ({
    secretPath,
    projectId,
    environmentSlug
  }: TQueueSecretSyncsByPathDTO) => {
    const environment = await projectEnvDAL.findOne({ projectId, slug: environmentSlug });
    if (!environment) return;

    const folder = await folderDAL.findBySecretPath(projectId, environmentSlug, secretPath);

    const ancestorFolders = (
      await folderDAL.findByManySecretPath(
        getAncestorPaths(secretPath).map((path) => ({ envId: environment.id, secretPath: path }))
      )
    ).filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));

    const candidateSyncs = await secretSyncDAL.find(
      {
        $in: { folderId: [...ancestorFolders.map((entry) => entry.id), ...(folder ? [folder.id] : [])] },
        isAutoSyncEnabled: true
      },
      undefined,
      { includeFolderPath: false }
    );

    // A sync on the path itself always matches, whether or not it includes subfolders. A sync on an
    // ancestor folder only matches when it includes them, so a sync rooted above this path that does
    // not is never triggered by a change it was never configured to cover.
    // The move and copy warnings in frontend/src/helpers/secretSyncCoverage.ts mirror this rule.
    const secretSyncs = candidateSyncs.filter(
      (sync) => (folder && sync.folderId === folder.id) || sync.includeAllSubFolders
    );

    await secretSyncDAL.update(
      {
        $in: {
          id: secretSyncs.map((sync) => sync.id)
        }
      },
      {
        syncStatus: SecretSyncStatus.Pending
      }
    );

    await Promise.all(
      secretSyncs.map((secretSync) =>
        queueSecretSyncSyncSecretsById({
          syncId: secretSync.id
        })
      )
    );
  };

  const $handleAcquireLockFailure = async (job: SecretSyncActionJob) => {
    const { syncId, auditLogInfo } = job.data;

    switch (job.name) {
      case QueueJobs.SecretSyncSyncSecrets: {
        const { failedToAcquireLockCount = 0, ...rest } = job.data as TQueueSecretSyncSyncSecretsByIdDTO;

        if (failedToAcquireLockCount < REQUEUE_LIMIT) {
          await queueSecretSyncSyncSecretsById({ ...rest, failedToAcquireLockCount: failedToAcquireLockCount + 1 });
          return;
        }

        const secretSync = await secretSyncDAL.transaction(async (tx) => {
          const sync = await secretSyncDAL.updateById(
            syncId,
            {
              syncStatus: SecretSyncStatus.Failed,
              lastSyncMessage:
                "Failed to run job. This typically happens when a sync is already in progress. Please try again.",
              lastSyncJobId: job.id
            },
            { tx }
          );
          await $emitSecretSyncFailed(sync, SecretSyncAction.SyncSecrets, tx);
          return sync;
        });

        recordSecretSyncOutcomeMetric({
          destination: secretSync.destination,
          operation: "sync",
          outcome: "failure",
          attemptsExhausted: true
        });

        await $queueSendSecretSyncFailedNotifications({
          secretSync,
          action: SecretSyncAction.SyncSecrets,
          auditLogInfo
        });

        break;
      }
      // Scott: the two cases below are unlikely to happen as we check the lock at the API level but including this as a fallback
      case QueueJobs.SecretSyncImportSecrets: {
        const secretSync = await secretSyncDAL.transaction(async (tx) => {
          const sync = await secretSyncDAL.updateById(
            syncId,
            {
              importStatus: SecretSyncStatus.Failed,
              lastImportMessage:
                "Failed to run job. This typically happens when a sync is already in progress. Please try again.",
              lastImportJobId: job.id
            },
            { tx }
          );
          await $emitSecretSyncFailed(sync, SecretSyncAction.ImportSecrets, tx);
          return sync;
        });

        recordSecretSyncOutcomeMetric({
          destination: secretSync.destination,
          operation: "import",
          outcome: "failure",
          attemptsExhausted: true
        });

        await $queueSendSecretSyncFailedNotifications({
          secretSync,
          action: SecretSyncAction.ImportSecrets,
          auditLogInfo
        });

        break;
      }
      case QueueJobs.SecretSyncRemoveSecrets: {
        const secretSync = await secretSyncDAL.transaction(async (tx) => {
          const sync = await secretSyncDAL.updateById(
            syncId,
            {
              removeStatus: SecretSyncStatus.Failed,
              lastRemoveMessage:
                "Failed to run job. This typically happens when a sync is already in progress. Please try again.",
              lastRemoveJobId: job.id
            },
            { tx }
          );
          await $emitSecretSyncFailed(sync, SecretSyncAction.RemoveSecrets, tx);
          return sync;
        });

        recordSecretSyncOutcomeMetric({
          destination: secretSync.destination,
          operation: "remove",
          outcome: "failure",
          attemptsExhausted: true
        });

        await $queueSendSecretSyncFailedNotifications({
          secretSync,
          action: SecretSyncAction.RemoveSecrets,
          auditLogInfo
        });

        break;
      }
      default:
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        throw new Error(`Unhandled Secret Sync Job ${job.name}`);
    }
  };

  const $handleDailySecretSyncRetry = async () => {
    const updatedIds = await secretSyncDAL.updateAndReturnIds(
      {
        syncStatus: SecretSyncStatus.Failed,
        isAutoSyncEnabled: true,
        $in: { destination: [...SECRET_SYNC_DAILY_RETRY_DESTINATIONS] }
      },
      { syncStatus: SecretSyncStatus.Pending }
    );

    if (!updatedIds.length) return;

    await Promise.all(
      updatedIds.map((syncId) =>
        queueSecretSyncSyncSecretsById({
          syncId
        })
      )
    );
  };

  // Deleting a sync reaps its alerts inline. This covers syncs removed by a project cascade, which no sync
  // code sees and which nothing cascades to because alerts.resourceId has no foreign key.
  const $reapOrphanedSyncAlerts = async () => {
    let afterResourceId: string | undefined;
    let reapedBatches = 0;
    while (reapedBatches < MAX_ORPHAN_REAP_BATCHES) {
      // eslint-disable-next-line no-await-in-loop -- each page is read after the previous one is reaped
      const resourceIds = await alertLifecycleService.listResourceIds({
        resourceType: SECRET_SYNC_RESOURCE_TYPE,
        afterResourceId,
        limit: ORPHAN_REAP_BATCH_SIZE
      });
      if (resourceIds.length === 0) return;

      // eslint-disable-next-line no-await-in-loop -- see above
      const existingSyncIds = new Set(await secretSyncDAL.findExistingIds(resourceIds.filter(isUuidV4)));
      const orphanedSyncIds = resourceIds.filter((resourceId) => !existingSyncIds.has(resourceId.toLowerCase()));
      if (orphanedSyncIds.length) {
        // eslint-disable-next-line no-await-in-loop -- see above
        await alertLifecycleService.deleteAlertsForDeletedResources({
          resourceType: SECRET_SYNC_RESOURCE_TYPE,
          resourceIds: orphanedSyncIds
        });
        reapedBatches += 1;
      }
      if (resourceIds.length < ORPHAN_REAP_BATCH_SIZE) return;
      afterResourceId = resourceIds[resourceIds.length - 1];
    }
    logger.warn(`Stopped reaping orphaned secret sync alerts after ${MAX_ORPHAN_REAP_BATCHES} batches`);
  };

  queueService.start(QueueName.AppConnectionSecretSync, async (job) => {
    if (job.name === QueueJobs.SecretSyncSendActionFailedNotifications) {
      await $sendSecretSyncFailedNotifications(job as TSendSecretSyncFailedNotificationsJobDTO);
      return;
    }

    if (job.name === QueueJobs.DailySecretSyncRetry) {
      await $handleDailySecretSyncRetry();
      try {
        await $reapOrphanedSyncAlerts();
      } catch (error) {
        logger.error(error, "SecretSync: failed to reap orphaned secret sync alerts");
      }
      return;
    }

    const { syncId } = job.data as
      | TQueueSecretSyncSyncSecretsByIdDTO
      | TQueueSecretSyncImportSecretsByIdDTO
      | TQueueSecretSyncRemoveSecretsByIdDTO;

    const connectionId = await secretSyncDAL.findConnectionId(syncId);

    if (!connectionId) {
      // skip rather than throw, so it doesn't retry-storm when a sync is deleted.
      logger.info(`AppConnectionSecretSync: secret sync ${syncId} not found, skipping`);
      return;
    }

    let lock: Awaited<ReturnType<typeof keyStore.acquireLock>>;

    try {
      lock = await keyStore.acquireLock(
        [KeyStorePrefixes.SecretSyncLock(syncId)],
        // scott: not sure on this duration; syncs can take excessive amounts of time so we need to keep it locked,
        // but should always release below...
        SECRET_SYNC_LOCK_DURATION_MS
      );
    } catch (e) {
      logger.info(`SecretSync Failed to acquire lock [syncId=${syncId}] [job=${job.name}]`);

      await $handleAcquireLockFailure(job as SecretSyncActionJob);

      return;
    }

    // Waiting out a destination's rate limit can outlast the lock, letting another run of this sync write to the
    // destination at the same time, so a destination extends the lock before each wait. redlock returns a new lock on
    // extend, which the release below has to use.
    const extendLockForWait: TExtendSyncLockForWait = async (waitMs) => {
      if (!lock.extend) return;

      // redlock only takes whole milliseconds
      lock = await lock.extend(Math.ceil(waitMs + SECRET_SYNC_LOCK_DURATION_MS));
    };

    let admittedConnectionSlot = false;

    try {
      if (job.name === QueueJobs.SecretSyncSyncSecrets) {
        admittedConnectionSlot = await $tryAdmitConnectionConcurrency(connectionId);

        if (!admittedConnectionSlot) {
          logger.info(
            `SecretSync Concurrency limit reached [syncId=${syncId}] [job=${job.name}] [connectionId=${connectionId}]`
          );

          await $handleAcquireLockFailure(job as SecretSyncActionJob);

          return;
        }
      }

      const secretSync = await secretSyncDAL.findById(syncId);

      if (!secretSync) {
        logger.info(`AppConnectionSecretSync: secret sync ${syncId} not found, skipping`);
        return;
      }

      if (secretSync.connectionId !== connectionId && job.name === QueueJobs.SecretSyncSyncSecrets) {
        logger.info(
          `SecretSync connection changed, releasing slot and requeueing [syncId=${syncId}] [job=${job.name}] [connectionId=${connectionId}] [currentConnectionId=${secretSync.connectionId}]`
        );

        await $handleAcquireLockFailure(job as SecretSyncActionJob);

        return;
      }

      switch (job.name) {
        case QueueJobs.SecretSyncSyncSecrets: {
          await $handleSyncSecretsJob(job as TSecretSyncSyncSecretsDTO, secretSync, extendLockForWait);
          break;
        }
        case QueueJobs.SecretSyncImportSecrets:
          await $handleImportSecretsJob(job as TSecretSyncImportSecretsDTO, secretSync);
          break;
        case QueueJobs.SecretSyncRemoveSecrets:
          await $handleRemoveSecretsJob(job as TSecretSyncRemoveSecretsDTO, secretSync, extendLockForWait);
          break;
        default:
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          throw new Error(`Unhandled Secret Sync Job ${job.name}`);
      }
    } finally {
      if (admittedConnectionSlot) {
        await $releaseConnectionConcurrency(connectionId);
      }

      await lock.release();
    }
  });

  const startDailySecretSyncRetryJob = () => {
    cronJob.register({
      name: CronJobName.DailySecretSyncRetry,
      pattern: appCfg.isDailyResourceCleanUpDevelopmentMode ? "*/5 * * * *" : "0 0 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handler: async () => {
        await queueService.queue(
          QueueName.AppConnectionSecretSync,
          QueueJobs.DailySecretSyncRetry,
          undefined as never,
          { jobId: CronJobName.DailySecretSyncRetry }
        );
      }
    });
  };

  return {
    queueSecretSyncSyncSecretsById,
    queueSecretSyncImportSecretsById,
    queueSecretSyncRemoveSecretsById,
    queueSecretSyncsSyncSecretsByPath,
    startDailySecretSyncRetryJob
  };
};
