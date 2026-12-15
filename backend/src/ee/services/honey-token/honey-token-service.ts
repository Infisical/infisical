import { SecretType, TableName } from "@app/db/schemas";
import { THoneyTokens } from "@app/db/schemas/honey-tokens";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TAlertLifecycleService } from "@app/domains/platform/alerting/ce/module";
import type { TAuditLogEvent } from "@app/domains/platform/audit-log/ce/module";
import { TInAppNotificationService, NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { ProjectPermissionHoneyTokenActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError, UnauthorizedError } from "@app/lib/errors";
import { prefixWithSlash, removeTrailingSlash } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { OrderByDirection } from "@app/lib/types";
import { TQueueServiceFactory } from "@app/queue";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import { TFolderCommitServiceFactory } from "@app/services/folder-commit/folder-commit-service";
import { findProjectAdminUserIds } from "@app/services/membership/org-access-fns";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectBotServiceFactory } from "@app/services/project-bot/project-bot-service";
import { TProjectEnvDALFactory } from "@app/services/project-env/project-env-dal";
import { TProjectMembershipDALFactory } from "@app/services/project-membership/project-membership-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TResourceMetadataDALFactory } from "@app/services/resource-metadata/resource-metadata-dal";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";
import { TSecretTagDALFactory } from "@app/services/secret-tag/secret-tag-dal";
import { TSecretV2BridgeDALFactory } from "@app/services/secret-v2-bridge/secret-v2-bridge-dal";
import { fnSecretBulkDelete, fnSecretBulkInsert } from "@app/services/secret-v2-bridge/secret-v2-bridge-fns";
import { TSecretVersionV2DALFactory } from "@app/services/secret-v2-bridge/secret-version-dal";
import { TSecretVersionV2TagDALFactory } from "@app/services/secret-v2-bridge/secret-version-tag-dal";
import { prepareSecretWriteCiphers } from "@app/services/secret-v2-bridge/secret-write-cipher-fns";
import { TSecretQueueFactory } from "@app/services/secret/secret-queue";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes, THoneyTokenTriggeredEvent } from "@app/services/telemetry/telemetry-types";
import { TUserDALFactory } from "@app/services/user/user-dal";
import { TWebhookDALFactory } from "@app/services/webhook/webhook-dal";
import { fnTriggerWebhook } from "@app/services/webhook/webhook-fns";
import { WebhookEvents } from "@app/services/webhook/webhook-types";

import { EventType, TAuditLogServiceFactory } from "../audit-log/audit-log-types";
import { THoneyTokenConfigDALFactory } from "../honey-token-config/honey-token-config-dal";
import { THoneyTokenDALFactory } from "./honey-token-dal";
import { HoneyTokenStatus, HoneyTokenType } from "./honey-token-enums";
import { THoneyTokenEventDALFactory } from "./honey-token-event-dal";
import { emitHoneyTokenTriggered, HONEY_TOKEN_RESOURCE_TYPE } from "./honey-token-events";
import {
  getHoneyTokenProviderDefinition,
  getHoneyTokenServiceHooksByType,
  HONEY_TOKEN_PROVIDER_MAP
} from "./honey-token-provider-fns";
import {
  THoneyTokenByIdInput,
  THoneyTokenCreateInput,
  THoneyTokenListInput,
  THoneyTokenUpdateInput
} from "./honey-token-provider-types";
import {
  THoneyTokenDeploymentStatus,
  THoneyTokenTriggerDescription,
  THoneyTokenTriggerSignal
} from "./honey-token-service-types";
import { getHoneyTokenConfig, THoneyTokenEventsInput, THoneyTokenWebhookPayload } from "./honey-token-types";
import {
  createOpenAIProject as createOpenAIProjectWithAdminKey,
  getOpenAIErrorMessage,
  listOpenAIHoneyTokenProjects,
  toOpenAIHoneyTokenProjectName
} from "./openai/honey-token-openai-fns";
import {
  getOpenAIHoneyTokenAdminApiKey,
  queueOpenAIHoneyTokenProjectLockdown
} from "./openai/honey-token-openai-shared-fns";

const TRIGGER_NOTIFICATION_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

// Covers a whole creation, including the provider calls, so it outlives a slow one.
const CREATE_LOCK_TTL_MS = 30 * 1000;

const assertSupportedHoneyTokenType = (type: string): HoneyTokenType => {
  if (Object.hasOwn(HONEY_TOKEN_PROVIDER_MAP, type)) {
    return type as HoneyTokenType;
  }
  throw new BadRequestError({ message: "Unsupported honey token type" });
};

const assertHoneyTokenConnectionType = (type: HoneyTokenType, app: string) => {
  const provider = getHoneyTokenProviderDefinition(type);
  if (app !== provider.connectionApp) {
    throw new BadRequestError({
      message: `Honey Token is not configured for ${provider.name}`
    });
  }
};

const assertMappableCredentialFields = (type: HoneyTokenType, secretsMapping: Record<string, string>) => {
  const { mappableCredentialFields, name } = getHoneyTokenProviderDefinition(type);
  if (!mappableCredentialFields) return;

  const unknownFields = Object.keys(secretsMapping).filter((field) => !mappableCredentialFields.includes(field));
  if (unknownFields.length) {
    throw new BadRequestError({
      message: `${name} honey tokens can only map ${mappableCredentialFields.map((field) => `"${field}"`).join(", ")} to secrets, not ${unknownFields.map((field) => `"${field}"`).join(", ")}.`
    });
  }
};

export type THoneyTokenServiceFactory = ReturnType<typeof honeyTokenServiceFactory>;
export type THoneyTokenServiceFactoryDep = {
  honeyTokenDAL: THoneyTokenDALFactory;
  honeyTokenConfigDAL: THoneyTokenConfigDALFactory;
  honeyTokenEventDAL: Pick<THoneyTokenEventDALFactory, "create" | "countByHoneyTokenId" | "findByHoneyTokenId">;
  secretsPermissionService: TSecretsPermissionService;
  licenseService: TLicenseService;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  folderDAL: Pick<
    TSecretFolderDALFactory,
    "findBySecretPath" | "findBySecretPathMultiEnv" | "findSecretPathByFolderIds"
  >;
  projectBotService: Pick<TProjectBotServiceFactory, "getBotKey">;
  secretDAL: Pick<
    TSecretV2BridgeDALFactory,
    | "insertMany"
    | "upsertSecretReferences"
    | "sumSecretBytesInFolder"
    | "find"
    | "deleteMany"
    | "invalidateSecretCacheByProjectId"
  >;
  secretVersionDAL: Pick<TSecretVersionV2DALFactory, "insertMany" | "findLatestVersionMany">;
  secretVersionTagDAL: Pick<TSecretVersionV2TagDALFactory, "insertMany">;
  secretTagDAL: TSecretTagDALFactory;
  folderCommitService: Pick<TFolderCommitServiceFactory, "createCommit">;
  eventEmitter: TEventEmitter;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "insertMany">;
  secretQueueService: Pick<TSecretQueueFactory, "syncSecrets" | "removeSecretReminder">;
  queueService: Pick<TQueueServiceFactory, "queue">;
  webhookDAL: Pick<TWebhookDALFactory, "findAllWebhooks" | "transaction" | "update" | "bulkUpdate">;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "findOne">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  keyStore: Pick<TKeyStoreFactory, "acquireLock">;
  alertLifecycleService: Pick<TAlertLifecycleService, "within">;
  inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  projectMembershipDAL: Pick<TProjectMembershipDALFactory, "findAllProjectMembers">;
  orgDAL: Pick<TOrgDALFactory, "findMembership" | "findActorsWithActiveOrgAccess">;
  userDAL: Pick<TUserDALFactory, "find">;
};

type TTriggeredHoneyToken = Omit<THoneyTokens, "encryptedCredentials"> & { orgId: string; folderId: string };

type TSendTriggerNotificationInput = {
  orgId: string;
  honeyToken: TTriggeredHoneyToken;
  signal: THoneyTokenTriggerSignal;
  description: THoneyTokenTriggerDescription;
};

type THandleTriggerInput = {
  type: HoneyTokenType;
  signature: string | undefined;
  rawBody: string;
  payload: THoneyTokenWebhookPayload;
};

export const honeyTokenServiceFactory = ({
  honeyTokenDAL,
  honeyTokenConfigDAL,
  honeyTokenEventDAL,
  secretsPermissionService,
  licenseService,
  kmsDataKeyService,
  instanceConfigService,
  appConnectionDAL,
  appConnectionService,
  projectDAL,
  folderDAL,
  projectBotService,
  secretDAL,
  secretVersionDAL,
  secretVersionTagDAL,
  secretTagDAL,
  folderCommitService,
  eventEmitter,
  resourceMetadataDAL,
  secretQueueService,
  queueService,
  webhookDAL,
  projectEnvDAL,
  telemetryService,
  auditLogService,
  keyStore,
  alertLifecycleService,
  inAppNotificationService,
  projectMembershipDAL,
  orgDAL,
  userDAL
}: THoneyTokenServiceFactoryDep) => {
  const honeyTokenProviderHooksByType = getHoneyTokenServiceHooksByType({
    queueService,
    kmsDataKeyService,
    instanceConfigService,
    appConnectionDAL,
    honeyTokenDAL,
    honeyTokenConfigDAL
  });

  const $getOrgAppConnection =
    ({ type, projectId, actor }: { type: HoneyTokenType; projectId: string; actor: TActorContext }) =>
    async (connectionId: string) => {
      const provider = getHoneyTokenProviderDefinition(type);
      const appConnection = await appConnectionService.validateAppConnectionUsageById(
        provider.connectionApp,
        { connectionId, projectId },
        actor
      );

      if (appConnection.projectId) {
        throw new BadRequestError({
          message: `Honey token integrations only support organization-level app connections. Please use an organization-level app connection.`
        });
      }
      assertHoneyTokenConnectionType(type, appConnection.app);

      return appConnection;
    };

  const $create = async (
    {
      projectId,
      type,
      config: requestConfig,
      name,
      description,
      secretsMapping,
      environment,
      secretPath
    }: THoneyTokenCreateInput,
    actor: TActorContext
  ) => {
    const canonicalPath = prefixWithSlash(removeTrailingSlash(secretPath));

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionHoneyTokenActions.Create,
      subject: ProjectPermissionSub.HoneyTokens,
      fields: { environment, secretPath: canonicalPath }
    });

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);

    if (!folder) {
      throw new BadRequestError({
        message: `Could not find folder with path "${secretPath}" in environment "${environment}"`
      });
    }

    const providerType = assertSupportedHoneyTokenType(type);
    const providerHooks = honeyTokenProviderHooksByType[providerType];
    if (!providerHooks) {
      throw new BadRequestError({ message: "Unsupported honey token type" });
    }

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.HoneyTokens)) {
      throw new BadRequestError({
        message: "Failed to create honey token due to plan restriction. Upgrade plan to use honey tokens."
      });
    }

    if (plan.isLimited(PlanLimit.HoneyTokens)) {
      // From the primary: a replica behind the previous lock holder's commit would undercount.
      const honeyTokensCreated = await honeyTokenDAL.transaction((tx) => honeyTokenDAL.countByOrgId(actor.org.id, tx));
      if (plan.exceeds(PlanLimit.HoneyTokens, honeyTokensCreated)) {
        throw new BadRequestError({
          message: `Failed to create honey token because your organization has reached its honey token limit (${honeyTokensCreated}/${plan.limit(PlanLimit.HoneyTokens)}).`
        });
      }
    }

    const { shouldUseSecretV2Bridge } = await projectBotService.getBotKey(projectId);

    if (!shouldUseSecretV2Bridge) {
      throw new BadRequestError({
        message: "Project version does not support honey tokens. Please upgrade your project."
      });
    }

    assertMappableCredentialFields(providerType, secretsMapping);

    const { target, orgConnection, providerConfig } = await providerHooks.prepareCreate({
      config: requestConfig,
      orgId: actor.org.id,
      getAppConnection: $getOrgAppConnection({ type: providerType, projectId, actor })
    });
    const config = getHoneyTokenProviderDefinition(providerType).rowConfigSchema.parse({
      managedBy: target.managedBy,
      ...providerConfig
    });

    const existingHoneyToken = await honeyTokenDAL.findOne({ name, folderId: folder.id });

    if (existingHoneyToken) {
      throw new BadRequestError({
        message: `A honey token with the name "${name}" already exists at the path "${secretPath}" in environment "${environment}"`
      });
    }

    const secretKeys = Object.values(secretsMapping);

    if (new Set(secretKeys).size !== secretKeys.length) {
      throw new BadRequestError({
        message: `Secrets mapping keys must be unique. "${secretKeys.join(", ")}" contains duplicate keys.`
      });
    }

    const conflictingSecrets = await secretDAL.find({
      $in: {
        [`${TableName.SecretV2}.key` as "key"]: secretKeys
      },
      [`${TableName.SecretV2}.folderId` as "folderId"]: folder.id,
      [`${TableName.SecretV2}.type` as "type"]: SecretType.Shared
    });

    if (conflictingSecrets.length) {
      throw new BadRequestError({
        message: `The following secrets already exist at the path "${secretPath}": ${conflictingSecrets
          .map(({ key }) => key)
          .join(", ")}`
      });
    }

    let stackDeployment: THoneyTokenDeploymentStatus | undefined;

    if (orgConnection) {
      // Checked before any credentials exist, so a stack that is not deployed never leaves an IAM user behind.
      stackDeployment = providerHooks.verifyDeployment
        ? await providerHooks.verifyDeployment({ ...orgConnection, orgId: actor.org.id })
        : undefined;

      if (stackDeployment && !stackDeployment.deployed) {
        throw new BadRequestError({
          message: `Honey token deployment verification failed. CloudFormation stack is not deployed${
            stackDeployment.status ? ` (status: ${stackDeployment.status})` : ""
          }.`
        });
      }
    }

    const { credentials: honeyTokenCredentials, tokenIdentifier } = await providerHooks.createCredentials(
      target,
      config
    );

    // From here on the provider credentials exist, so any failure, including invalid input caught below, has
    // to revoke them or they are left behind with no row to find them by.
    let honeyToken: THoneyTokens;
    try {
      const { secretManager: projectCipher, blindIndexer } = await prepareSecretWriteCiphers({
        kmsDataKeyService,
        projectId,
        orgId: actor.org.id
      });
      const { encryptor: credentialEncryptor } = projectCipher;

      const encryptedCredentials = credentialEncryptor({
        plainText: Buffer.from(JSON.stringify(honeyTokenCredentials))
      }).cipherTextBlob;
      const { encryptor: secretEncryptor } = projectCipher;

      const secretEntries = Object.entries(secretsMapping).map(([credentialField, secretKey]) => {
        const credentialValue = honeyTokenCredentials[credentialField];
        if (credentialValue === undefined) {
          throw new BadRequestError({
            message: `Secrets mapping key "${credentialField}" does not exist in generated credentials for this honey token type`
          });
        }

        return { key: secretKey, value: credentialValue };
      });

      honeyToken = await honeyTokenDAL.transaction(async (tx) => {
        const createdHoneyToken = await honeyTokenDAL.create(
          {
            name,
            description,
            type: providerType,
            config,
            status: HoneyTokenStatus.Active,
            projectId,
            folderId: folder.id,
            encryptedCredentials,
            secretsMapping,
            tokenIdentifier,
            createdByUserId: actor.principal.id
          },
          tx
        );

        const inputSecretsWithBlindIndex = await Promise.all(
          secretEntries.map(async ({ key, value }) => ({
            key,
            type: SecretType.Shared,
            encryptedValue: secretEncryptor({
              plainText: Buffer.from(value)
            }).cipherTextBlob,
            blindIndexes: await blindIndexer.generateBlindIndexes(Buffer.from(value)),
            references: []
          }))
        );

        const createdSecrets = await fnSecretBulkInsert({
          folderId: folder.id,
          eventEmitter,
          eventScope: { projectId, environment, secretPath: folder.path },
          orgId: actor.org.id,
          inputSecrets: inputSecretsWithBlindIndex,
          secretDAL,
          secretVersionDAL,
          secretVersionTagDAL,
          secretTagDAL,
          folderCommitService,
          resourceMetadataDAL,
          actor: {
            type: actor.principal.type,
            actorId: actor.principal.id
          },
          tx
        });

        await honeyTokenDAL.createSecretMappings(
          createdHoneyToken.id,
          createdSecrets.map((secret) => secret.id),
          tx
        );

        return createdHoneyToken;
      });
    } catch (err) {
      await providerHooks
        .revokeCredentials({ target, credentials: honeyTokenCredentials, config })
        .catch((revokeErr: unknown) => {
          logger.error(
            { err: revokeErr, tokenIdentifier },
            `Failed to clean up honey token credentials after create failed [orgId=${actor.org.id}] [tokenIdentifier=${tokenIdentifier}]`
          );
        });
      throw err;
    }

    await secretDAL.invalidateSecretCacheByProjectId(projectId);
    await secretQueueService.syncSecrets({
      orgId: actor.org.id,
      secretPath,
      projectId,
      environmentSlug: environment,
      environmentName: folder.environment.name,
      excludeReplication: true
    });

    return {
      honeyToken: { ...honeyToken, config: getHoneyTokenConfig(honeyToken) },
      ...(stackDeployment ? { stackDeployment } : {})
    };
  };

  // One creation per org at a time: concurrent requests would all pass the limit check before any of them
  // commits, each creating a user in the provider account.
  const create = async (input: THoneyTokenCreateInput, actor: TActorContext) => {
    let lock: Awaited<ReturnType<typeof keyStore.acquireLock>>;
    try {
      lock = await keyStore.acquireLock([KeyStorePrefixes.HoneyTokenCreateLock(actor.org.id)], CREATE_LOCK_TTL_MS, {
        retryCount: 25,
        retryDelay: 400,
        retryJitter: 50
      });
    } catch {
      throw new BadRequestError({
        message: "Another honey token is being created in your organization. Try again in a few seconds."
      });
    }

    try {
      return await $create(input, actor);
    } finally {
      await lock.release();
    }
  };

  // Includes environments pending deletion so update and revoke keep working during the grace period,
  // and the permission check gets the real environment and path.
  const $findHoneyTokenFolder = async (honeyToken: { id: string; projectId: string; folderId: string }) => {
    const [folderWithEnv] = await folderDAL.findSecretPathByFolderIds(
      honeyToken.projectId,
      [honeyToken.folderId],
      undefined,
      { readFromPrimary: true, includePendingDeletion: true }
    );
    if (!folderWithEnv) {
      throw new NotFoundError({ message: `Folder of honey token with ID "${honeyToken.id}" not found` });
    }
    return folderWithEnv;
  };

  const updateHoneyToken = async (
    { honeyTokenId, name, description, secretsMapping }: THoneyTokenUpdateInput,
    actor: TActorContext
  ) => {
    const honeyToken = await honeyTokenDAL.findLiveById(honeyTokenId);
    if (!honeyToken) {
      throw new NotFoundError({ message: `Honey token with ID "${honeyTokenId}" not found` });
    }

    const { projectId } = honeyToken;
    const folderWithEnv = await $findHoneyTokenFolder(honeyToken);
    const eventScope = { projectId, environment: folderWithEnv.environmentSlug, secretPath: folderWithEnv.path };
    const { permission: updatePermission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    updatePermission.assert({
      action: ProjectPermissionHoneyTokenActions.Edit,
      subject: ProjectPermissionSub.HoneyTokens,
      fields: {
        environment: folderWithEnv.environmentSlug,
        secretPath: folderWithEnv.path
      }
    });

    const updatePlan = await licenseService.getPlan(actor.org.id);
    if (!updatePlan.has(PlanFeature.HoneyTokens)) {
      throw new BadRequestError({
        message: "Failed to update honey token due to plan restriction. Upgrade plan to use honey tokens."
      });
    }

    if (honeyToken.status === HoneyTokenStatus.Revoked) {
      throw new BadRequestError({ message: "Cannot update a revoked honey token" });
    }

    if (name && name !== honeyToken.name) {
      const existingHoneyToken = await honeyTokenDAL.findOne({ name, folderId: honeyToken.folderId });

      if (existingHoneyToken) {
        throw new BadRequestError({
          message: `A honey token with the name "${name}" already exists in this path`
        });
      }
    }

    const oldMapping = honeyToken.secretsMapping as Record<string, string>;
    const hasSecretsMappingChanges =
      secretsMapping !== undefined &&
      (Object.keys(oldMapping).length !== Object.keys(secretsMapping).length ||
        Object.entries(secretsMapping).some(
          ([credentialField, secretKey]) => oldMapping[credentialField] !== secretKey
        ));

    const updatePayload = {
      ...(name !== undefined && { name }),
      ...(description !== undefined && { description }),
      ...(hasSecretsMappingChanges && { secretsMapping })
    };

    const $updateHoneyTokenWithSecretsMappingChanges = async (nextSecretsMapping: Record<string, string>) => {
      assertMappableCredentialFields(assertSupportedHoneyTokenType(honeyToken.type), nextSecretsMapping);
      const newSecretKeys = Object.values(nextSecretsMapping);

      if (new Set(newSecretKeys).size !== newSecretKeys.length) {
        throw new BadRequestError({
          message: `Secrets mapping keys must be unique. "${newSecretKeys.join(", ")}" contains duplicate keys.`
        });
      }

      const changedKeys = newSecretKeys.filter((key) => !Object.values(oldMapping).includes(key));

      if (changedKeys.length > 0) {
        const conflictingSecrets = await secretDAL.find({
          $in: {
            [`${TableName.SecretV2}.key` as "key"]: changedKeys
          },
          [`${TableName.SecretV2}.folderId` as "folderId"]: honeyToken.folderId,
          [`${TableName.SecretV2}.type` as "type"]: SecretType.Shared
        });

        if (conflictingSecrets.length) {
          throw new BadRequestError({
            message: `The following secrets already exist: ${conflictingSecrets.map(({ key }) => key).join(", ")}`
          });
        }
      }

      const oldSecretKeys = Object.values(oldMapping);

      const { secretManager: projectCipher, blindIndexer } = await prepareSecretWriteCiphers({
        kmsDataKeyService,
        projectId,
        orgId: actor.org.id
      });

      const { decryptor } = projectCipher;

      const decryptedCredentials = JSON.parse(
        decryptor({ cipherTextBlob: honeyToken.encryptedCredentials }).toString()
      ) as Record<string, string>;

      const { encryptor: secretEncryptor } = projectCipher;

      const secretEntries = Object.entries(nextSecretsMapping).map(([credentialField, secretKey]) => {
        const credentialValue = decryptedCredentials[credentialField];
        if (credentialValue === undefined) {
          throw new BadRequestError({
            message: `Secrets mapping key "${credentialField}" does not exist in stored credentials for this honey token type`
          });
        }

        return { key: secretKey, value: credentialValue };
      });

      return honeyTokenDAL.transaction(async (tx) => {
        await fnSecretBulkDelete({
          folderId: honeyToken.folderId,
          eventEmitter,
          eventScope,
          projectId,
          inputSecrets: oldSecretKeys.map((key) => ({ type: SecretType.Shared, secretKey: key })),
          actorId: actor.principal.id,
          secretDAL,
          secretQueueService,
          folderCommitService,
          secretVersionDAL,
          tx
        });

        const inputSecretsWithBlindIndex = await Promise.all(
          secretEntries.map(async ({ key, value }) => ({
            key,
            type: SecretType.Shared,
            encryptedValue: secretEncryptor({
              plainText: Buffer.from(value)
            }).cipherTextBlob,
            blindIndexes: await blindIndexer.generateBlindIndexes(Buffer.from(value)),
            references: []
          }))
        );

        const createdSecrets = await fnSecretBulkInsert({
          folderId: honeyToken.folderId,
          eventEmitter,
          eventScope,
          orgId: actor.org.id,
          inputSecrets: inputSecretsWithBlindIndex,
          secretDAL,
          secretVersionDAL,
          secretVersionTagDAL,
          secretTagDAL,
          folderCommitService,
          resourceMetadataDAL,
          actor: {
            type: actor.principal.type,
            actorId: actor.principal.id
          },
          tx
        });

        await honeyTokenDAL.createSecretMappings(
          honeyToken.id,
          createdSecrets.map((secret) => secret.id),
          tx
        );

        return honeyTokenDAL.updateById(honeyTokenId, updatePayload, tx);
      });
    };

    const updated =
      hasSecretsMappingChanges && secretsMapping
        ? await $updateHoneyTokenWithSecretsMappingChanges(secretsMapping)
        : await honeyTokenDAL.updateById(honeyTokenId, updatePayload);

    await secretDAL.invalidateSecretCacheByProjectId(projectId);

    const [folderInfo] = await folderDAL.findSecretPathByFolderIds(projectId, [honeyToken.folderId]);
    if (folderInfo && hasSecretsMappingChanges) {
      await secretQueueService.syncSecrets({
        orgId: actor.org.id,
        secretPath: folderInfo.path,
        projectId,
        environmentSlug: folderInfo.environmentSlug,
        environmentName: folderInfo.environmentName,
        excludeReplication: true
      });
    }

    return {
      honeyToken: { ...updated, config: getHoneyTokenConfig(updated) },
      folderInfo
    };
  };

  const revokeHoneyToken = async ({ honeyTokenId }: THoneyTokenByIdInput, actor: TActorContext) => {
    const honeyToken = await honeyTokenDAL.findLiveById(honeyTokenId);
    if (!honeyToken) {
      throw new NotFoundError({ message: `Honey token with ID "${honeyTokenId}" not found` });
    }

    const { projectId } = honeyToken;
    const folderWithEnv = await $findHoneyTokenFolder(honeyToken);
    const eventScope = { projectId, environment: folderWithEnv.environmentSlug, secretPath: folderWithEnv.path };
    const { permission: revokePermission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    revokePermission.assert({
      action: ProjectPermissionHoneyTokenActions.Revoke,
      subject: ProjectPermissionSub.HoneyTokens,
      fields: {
        environment: folderWithEnv.environmentSlug,
        secretPath: folderWithEnv.path
      }
    });

    const revokePlan = await licenseService.getPlan(actor.org.id);
    if (!revokePlan.has(PlanFeature.HoneyTokens)) {
      throw new BadRequestError({
        message: "Failed to revoke honey token due to plan restriction. Upgrade plan to use honey tokens."
      });
    }

    if (honeyToken.status === HoneyTokenStatus.Revoked) {
      throw new BadRequestError({ message: "Honey token is already revoked" });
    }
    const type = assertSupportedHoneyTokenType(honeyToken.type);

    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });

    const decryptedCredentials = JSON.parse(
      decryptor({ cipherTextBlob: honeyToken.encryptedCredentials }).toString()
    ) as Record<string, string>;

    const providerHooks = honeyTokenProviderHooksByType[type];
    if (!providerHooks) throw new BadRequestError({ message: "Unsupported honey token type" });

    const target = await providerHooks.getRevokeTarget({
      honeyToken,
      orgId: actor.org.id,
      getAppConnection: $getOrgAppConnection({ type, projectId, actor })
    });

    await providerHooks.revokeCredentials({
      target,
      credentials: decryptedCredentials,
      config: getHoneyTokenConfig(honeyToken)
    });

    const secretKeys = Object.values(honeyToken.secretsMapping as Record<string, string>);

    await honeyTokenDAL.transaction(async (tx) => {
      await honeyTokenDAL.deleteSecretMappingsByHoneyTokenId(honeyTokenId, tx);

      await fnSecretBulkDelete({
        folderId: honeyToken.folderId,
        eventEmitter,
        eventScope,
        projectId,
        inputSecrets: secretKeys.map((key) => ({ type: SecretType.Shared, secretKey: key })),
        actorId: actor.principal.id,
        secretDAL,
        secretQueueService,
        folderCommitService,
        secretVersionDAL,
        tx
      });

      await honeyTokenDAL.updateById(
        honeyTokenId,
        {
          status: HoneyTokenStatus.Revoked,
          revokedAt: new Date(),
          revokedByUserId: actor.principal.id
        },
        tx
      );

      await alertLifecycleService.within(sealKnexTransaction(tx)).deleteAlertsForResource({
        orgId: actor.org.id,
        projectId,
        resourceType: HONEY_TOKEN_RESOURCE_TYPE,
        resourceId: honeyTokenId
      });
    });

    await secretDAL.invalidateSecretCacheByProjectId(projectId);

    const [folderInfo] = await folderDAL.findSecretPathByFolderIds(projectId, [honeyToken.folderId]);
    if (folderInfo) {
      await secretQueueService.syncSecrets({
        orgId: actor.org.id,
        secretPath: folderInfo.path,
        projectId,
        environmentSlug: folderInfo.environmentSlug,
        environmentName: folderInfo.environmentName,
        excludeReplication: true
      });
    }

    return { honeyTokenId, honeyToken, folderInfo };
  };

  const deleteHoneyToken = async ({ honeyTokenId }: THoneyTokenByIdInput, actor: TActorContext) => {
    const honeyToken = await honeyTokenDAL.findLiveById(honeyTokenId);
    if (!honeyToken) {
      throw new NotFoundError({ message: `Honey token with ID "${honeyTokenId}" not found` });
    }

    const folderWithEnv = await $findHoneyTokenFolder(honeyToken);
    const { permission: deletePermission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: honeyToken.projectId
    });
    const honeyTokenFields = { environment: folderWithEnv.environmentSlug, secretPath: folderWithEnv.path };
    // Deleting only removes the record of a token that revoke already disabled, so it shares revoke's permission.
    // Read is required too, because the response returns the token.
    deletePermission.assert({
      action: ProjectPermissionHoneyTokenActions.Read,
      subject: ProjectPermissionSub.HoneyTokens,
      fields: honeyTokenFields
    });
    deletePermission.assert({
      action: ProjectPermissionHoneyTokenActions.Revoke,
      subject: ProjectPermissionSub.HoneyTokens,
      fields: honeyTokenFields
    });

    await honeyTokenDAL.transaction(async (tx) => {
      // The status is checked on the primary in the delete itself, since the replica read above can still see a
      // token revoked moments ago as active.
      const deleted = await honeyTokenDAL.delete({ id: honeyTokenId, status: HoneyTokenStatus.Revoked }, tx);
      if (!deleted.length) {
        throw new BadRequestError({
          message: `Honey token "${honeyToken.name}" must be revoked before it can be deleted`
        });
      }

      await alertLifecycleService
        .within(sealKnexTransaction(tx))
        .deleteAlertsForDeletedResource({ resourceType: HONEY_TOKEN_RESOURCE_TYPE, resourceId: honeyTokenId });
    });

    return { honeyToken: { ...honeyToken, config: getHoneyTokenConfig(honeyToken) }, folderInfo: folderWithEnv };
  };

  const resetHoneyToken = async ({ honeyTokenId }: THoneyTokenByIdInput, actor: TActorContext) => {
    const honeyToken = await honeyTokenDAL.findLiveById(honeyTokenId);
    if (!honeyToken) {
      throw new NotFoundError({ message: `Honey token with ID "${honeyTokenId}" not found` });
    }

    const [folderWithEnv] = await folderDAL.findSecretPathByFolderIds(honeyToken.projectId, [honeyToken.folderId]);
    const { permission: resetPermission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: honeyToken.projectId
    });
    resetPermission.assert({
      action: ProjectPermissionHoneyTokenActions.Reset,
      subject: ProjectPermissionSub.HoneyTokens,
      fields: {
        environment: folderWithEnv?.environmentSlug ?? "",
        secretPath: folderWithEnv?.path ?? "/"
      }
    });

    const resetProvider = getHoneyTokenProviderDefinition(assertSupportedHoneyTokenType(honeyToken.type));
    if (!resetProvider.supportsReset) {
      throw new BadRequestError({
        message: `${resetProvider.name} honey tokens report only their first use, so a reset one could never trigger again. Revoke this honey token and create a new one instead.`
      });
    }

    if (honeyToken.status !== HoneyTokenStatus.Triggered) {
      throw new BadRequestError({ message: "Only triggered honey tokens can be reset" });
    }

    const updated = await honeyTokenDAL.updateById(honeyTokenId, {
      status: HoneyTokenStatus.Active,
      lastResetAt: new Date(),
      lastTriggeredAt: null,
      resetByUserId: actor.principal.id
    });

    return { honeyToken: { ...updated, config: getHoneyTokenConfig(updated) } };
  };

  const getDashboardHoneyTokenCount = async (
    {
      projectId,
      environments,
      secretPath,
      search
    }: {
      projectId: string;
      environments: string[];
      secretPath: string;
      search?: string;
    },
    actor: TActorContext
  ) => {
    const { permission: readPermission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const canonicalSecretPath = prefixWithSlash(removeTrailingSlash(secretPath));
    const folders = await folderDAL.findBySecretPathMultiEnv(projectId, environments, secretPath);
    if (!folders.length) return 0;

    const allowedFolders = folders.filter((f) =>
      readPermission.can({
        action: ProjectPermissionHoneyTokenActions.Read,
        subject: ProjectPermissionSub.HoneyTokens,
        fields: {
          environment: f.environment.slug,
          secretPath: canonicalSecretPath
        }
      })
    );
    if (!allowedFolders.length) return 0;

    const folderIds = allowedFolders.map((f) => f.id);
    return honeyTokenDAL.countByFolderIds(folderIds, search);
  };

  const getOrgHoneyTokenLimit = async ({ projectId }: { projectId: string }, actor: TActorContext) => {
    const { permission: limitPermission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    limitPermission.assert({
      action: ProjectPermissionHoneyTokenActions.Read,
      subject: ProjectPermissionSub.HoneyTokens
    });

    const limitPlan = await licenseService.getPlan(actor.org.id);
    if (!limitPlan.has(PlanFeature.HoneyTokens)) {
      throw new BadRequestError({
        message: "Failed to access honey token limits due to plan restriction. Upgrade plan to use honey tokens."
      });
    }
    const used = await honeyTokenDAL.countByOrgId(actor.org.id);

    return {
      used,
      limit: limitPlan.limit(PlanLimit.HoneyTokens)
    };
  };

  const getDashboardHoneyTokens = async (
    { projectId, environments, secretPath, search, orderBy, orderDirection, limit, offset }: THoneyTokenListInput,
    actor: TActorContext
  ) => {
    const { permission: readPermission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const canonicalSecretPath = prefixWithSlash(removeTrailingSlash(secretPath));
    const folders = await folderDAL.findBySecretPathMultiEnv(projectId, environments, secretPath);
    if (!folders.length) return [];

    const allowedFolders = folders.filter((f) =>
      readPermission.can({
        action: ProjectPermissionHoneyTokenActions.Read,
        subject: ProjectPermissionSub.HoneyTokens,
        fields: {
          environment: f.environment.slug,
          secretPath: canonicalSecretPath
        }
      })
    );
    if (!allowedFolders.length) return [];

    const folderIds = allowedFolders.map((f) => f.id);
    let honeyTokens = await honeyTokenDAL.findByFolderIds(folderIds);

    if (search) {
      honeyTokens = honeyTokens.filter((ht) => ht.name.toLowerCase().includes(search.toLowerCase()));
    }

    if (orderBy === "name") {
      honeyTokens.sort((a, b) => {
        const cmp = a.name.localeCompare(b.name);
        return orderDirection === OrderByDirection.DESC ? -cmp : cmp;
      });
    }

    if (offset !== undefined && limit !== undefined) {
      honeyTokens = honeyTokens.slice(offset, offset + limit);
    }

    return honeyTokens;
  };

  const getCredentials = async ({ honeyTokenId }: THoneyTokenByIdInput, actor: TActorContext) => {
    const honeyToken = await honeyTokenDAL.findLiveById(honeyTokenId);
    if (!honeyToken) {
      throw new NotFoundError({ message: `Honey token with ID "${honeyTokenId}" not found` });
    }

    const [folderWithEnv] = await folderDAL.findSecretPathByFolderIds(honeyToken.projectId, [honeyToken.folderId]);
    const { permission: credentialPermission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: honeyToken.projectId
    });
    credentialPermission.assert({
      action: ProjectPermissionHoneyTokenActions.ReadCredentials,
      subject: ProjectPermissionSub.HoneyTokens,
      fields: {
        environment: folderWithEnv?.environmentSlug ?? "",
        secretPath: folderWithEnv?.path ?? "/"
      }
    });

    if (honeyToken.status === HoneyTokenStatus.Revoked) {
      throw new BadRequestError({ message: "Cannot retrieve credentials for a revoked honey token" });
    }

    const type = assertSupportedHoneyTokenType(honeyToken.type);
    const providerHooks = honeyTokenProviderHooksByType[type];
    if (!providerHooks) throw new BadRequestError({ message: "Unsupported honey token type" });

    return {
      type,
      credentials: await providerHooks.getCredentialsForDisplay({
        encryptedCredentials: honeyToken.encryptedCredentials,
        projectId: honeyToken.projectId
      })
    };
  };

  const $triggerWebhookNotification = async ({
    orgId,
    honeyToken,
    signal,
    description
  }: TSendTriggerNotificationInput) => {
    try {
      const [project, folderInfo] = await Promise.all([
        projectDAL.findById(honeyToken.projectId),
        folderDAL.findSecretPathByFolderIds(honeyToken.projectId, [honeyToken.folderId]).then((res) => res[0])
      ]);

      if (!project || !folderInfo) return;

      const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
        type: KmsDataKey.SecretManager,
        projectId: honeyToken.projectId
      });

      await fnTriggerWebhook({
        projectId: honeyToken.projectId,
        environment: folderInfo.environmentSlug,
        secretPath: folderInfo.path || "/",
        webhookDAL,
        projectEnvDAL,
        projectDAL,
        auditLogService,
        secretManagerDecryptor: (value) => secretManagerDecryptor({ cipherTextBlob: value }).toString(),
        event: {
          type: WebhookEvents.HoneyTokenTriggered,
          payload: {
            honeyTokenName: honeyToken.name,
            honeyTokenType: honeyToken.type,
            projectId: honeyToken.projectId,
            projectName: project.name,
            environment: folderInfo.environmentSlug,
            environmentName: folderInfo.environmentName,
            secretPath: folderInfo.path || "/",
            eventName: signal.eventName,
            sourceIp: signal.sourceIp ?? "Unknown",
            awsRegion: signal.region ?? "",
            details: description.details
          }
        }
      });
    } catch (err) {
      logger.error(
        { err, orgId, honeyTokenId: honeyToken.id },
        `Failed to trigger honey token webhook [orgId=${orgId}] [honeyTokenId=${honeyToken.id}]`
      );
    }
  };

  const $sendInAppTriggerNotification = async ({ orgId, honeyToken, description }: TSendTriggerNotificationInput) => {
    try {
      const [adminUserIds, [folderInfo]] = await Promise.all([
        findProjectAdminUserIds({ projectMembershipDAL, orgDAL, userDAL }, { orgId, projectId: honeyToken.projectId }),
        folderDAL.findSecretPathByFolderIds(honeyToken.projectId, [honeyToken.folderId], undefined, {
          includePendingDeletion: true
        })
      ]);
      if (adminUserIds.size === 0) return;

      const query = new URLSearchParams({ honeyTokenId: honeyToken.id, secretPath: folderInfo?.path || "/" });
      const link = `/organizations/${orgId}/projects/secret-management/${honeyToken.projectId}/overview?${query.toString()}`;
      await inAppNotificationService.createUserNotifications(
        [...adminUserIds].map((userId) => ({
          userId,
          orgId,
          type: NotificationType.HONEY_TOKEN_TRIGGERED,
          title: "Honey Token Triggered",
          body: description.message,
          link
        }))
      );
    } catch (err) {
      logger.error(
        { err, orgId, honeyTokenId: honeyToken.id },
        `Failed to send honey token in-app notification [orgId=${orgId}] [honeyTokenId=${honeyToken.id}]`
      );
    }
  };

  // Every trigger, pushed or polled, goes through here, so the event row, the cooldown mark and the alert event
  // commit together.
  const recordTrigger = async ({
    honeyToken,
    signal,
    telemetryProperties
  }: {
    honeyToken: TTriggeredHoneyToken;
    signal: THoneyTokenTriggerSignal;
    telemetryProperties: Omit<THoneyTokenTriggeredEvent["properties"], "type">;
  }) => {
    // The cooldown is what keeps a burst of calls with the decoy key from flooding every channel, since
    // event-triggered alerts are never deduplicated.
    const updatedToken = await honeyTokenDAL.transaction(async (tx) => {
      await honeyTokenEventDAL.create(
        { honeyTokenId: honeyToken.id, eventType: honeyToken.type, metadata: signal.metadata },
        tx
      );

      const markedToken = await honeyTokenDAL.tryMarkTriggered(honeyToken.id, TRIGGER_NOTIFICATION_COOLDOWN_MS, tx);
      if (markedToken) {
        await emitHoneyTokenTriggered(
          eventEmitter,
          {
            orgId: honeyToken.orgId,
            projectId: honeyToken.projectId,
            honeyTokenId: honeyToken.id,
            triggeredAt: markedToken.lastTriggeredAt ?? new Date(),
            eventName: signal.eventName,
            eventTime: signal.eventTime,
            sourceIp: signal.sourceIp,
            awsRegion: signal.region
          },
          tx
        );
      }
      return markedToken;
    });

    void telemetryService
      .sendPostHogEvents({
        event: PostHogEventTypes.HoneyTokenTriggered,
        distinctId: "anonymous-honey-token-trigger",
        anonymous: true,
        properties: {
          type: honeyToken.type,
          ...telemetryProperties
        }
      })
      .catch(() => {});
    if (!updatedToken) return { triggered: false };

    const description = getHoneyTokenProviderDefinition(honeyToken.type).describeTrigger({
      honeyTokenName: honeyToken.name,
      eventName: signal.eventName,
      sourceIp: signal.sourceIp,
      region: signal.region
    });
    void $triggerWebhookNotification({ orgId: honeyToken.orgId, honeyToken, signal, description });
    void $sendInAppTriggerNotification({ orgId: honeyToken.orgId, honeyToken, signal, description });

    const project = await projectDAL.findById(honeyToken.projectId);
    const auditMetadata = {
      honeyTokenId: honeyToken.id,
      name: honeyToken.name,
      projectId: honeyToken.projectId,
      projectName: project?.name ?? honeyToken.projectId,
      eventName: signal.eventName,
      eventTime: signal.eventTime
    };
    await auditLogService.createAuditLog({
      actor: {
        type: ActorType.UNKNOWN_USER,
        metadata: {}
      },
      orgId: honeyToken.orgId,
      projectId: honeyToken.projectId,
      event: {
        type: EventType.TRIGGER_HONEY_TOKEN,
        // The provider's fields match its own variant of the event, which TypeScript can't relate to the token's
        // type at runtime.
        metadata: {
          ...auditMetadata,
          type: honeyToken.type,
          ...description.auditFields
        } as Extract<TAuditLogEvent, { type: EventType.TRIGGER_HONEY_TOKEN }>["metadata"]
      }
    });

    return { triggered: true };
  };

  const handleTrigger = async ({ type, signature, rawBody, payload }: THandleTriggerInput) => {
    logger.info({ signature, type }, `Honey token trigger received [type=${type}]`);

    const providerType = assertSupportedHoneyTokenType(type);
    const { authenticateTrigger } = honeyTokenProviderHooksByType[providerType];
    if (!authenticateTrigger || providerType !== payload.type) {
      throw new BadRequestError({ message: "Unsupported honey token type" });
    }

    const startMs = Date.now();
    // Floor + random jitter prevents timing side-channel enumeration of registered
    // access key IDs. The jitter defeats statistical averaging across many requests.
    const MIN_RESPONSE_TIME_MS = 150;
    const JITTER_MAX_MS = 200;

    const rejectWithNormalizedTiming = async (): Promise<never> => {
      const elapsed = Date.now() - startMs;
      const jitter = Math.floor(Math.random() * JITTER_MAX_MS);
      const target = MIN_RESPONSE_TIME_MS + jitter;
      if (elapsed < target) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, target - elapsed);
        });
      }
      throw new UnauthorizedError({ message: "Invalid webhook request" });
    };

    if (!signature) return rejectWithNormalizedTiming();

    const parts = Object.fromEntries(signature.split(",").map((p) => p.split("="))) as Record<string, string>;
    const timestamp = parts.t;
    const signatureHash = parts.v1;
    if (!timestamp || !signatureHash) {
      return rejectWithNormalizedTiming();
    }

    const timestampMs = Number(timestamp) * 1000;
    if (Number.isNaN(timestampMs) || Math.abs(Date.now() - timestampMs) > SIGNATURE_TOLERANCE_MS) {
      return rejectWithNormalizedTiming();
    }

    const eventMetadata = payload.event;
    if (!eventMetadata) {
      return rejectWithNormalizedTiming();
    }

    const trigger = await authenticateTrigger({
      tokenIdentifier: eventMetadata.accessKeyId,
      timestamp,
      signatureHash,
      rawBody
    });
    if (trigger.outcome === "rejected") return rejectWithNormalizedTiming();
    if (trigger.outcome === "ignored") return { acknowledged: true };

    const { honeyToken } = trigger;
    if (!honeyToken.folderId || honeyToken.status === HoneyTokenStatus.Revoked) {
      return { acknowledged: true };
    }

    await recordTrigger({
      honeyToken: { ...honeyToken, folderId: honeyToken.folderId },
      signal: {
        eventName: eventMetadata.eventName,
        eventTime: eventMetadata.eventTime,
        sourceIp: eventMetadata.sourceIp ?? null,
        region: eventMetadata.awsRegion,
        metadata: eventMetadata
      },
      telemetryProperties: trigger.telemetryProperties
    });

    return { acknowledged: true };
  };

  const getHoneyTokenById = async ({ honeyTokenId }: THoneyTokenByIdInput, actor: TActorContext) => {
    const honeyToken = await honeyTokenDAL.findLiveById(honeyTokenId);
    if (!honeyToken) {
      throw new NotFoundError({ message: `Honey token with ID "${honeyTokenId}" not found` });
    }

    const [folderWithEnv] = await folderDAL.findSecretPathByFolderIds(honeyToken.projectId, [honeyToken.folderId]);
    const { permission: readPermission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: honeyToken.projectId
    });
    readPermission.assert({
      action: ProjectPermissionHoneyTokenActions.Read,
      subject: ProjectPermissionSub.HoneyTokens,
      fields: {
        environment: folderWithEnv?.environmentSlug ?? "",
        secretPath: folderWithEnv?.path ?? "/"
      }
    });

    const allInFolder = await honeyTokenDAL.findByFolderIds([honeyToken.folderId]);
    const match = allInFolder.find((ht) => ht.id === honeyTokenId);

    const openEvents = await honeyTokenEventDAL.countByHoneyTokenId(honeyTokenId, honeyToken.lastResetAt ?? undefined);

    return {
      honeyToken: {
        ...honeyToken,
        config: getHoneyTokenConfig(honeyToken),
        environment: match?.environment ?? null,
        folder: match?.folder ?? null,
        openEvents
      }
    };
  };

  const getHoneyTokenEvents = async ({ honeyTokenId, offset, limit }: THoneyTokenEventsInput, actor: TActorContext) => {
    const honeyToken = await honeyTokenDAL.findLiveById(honeyTokenId);
    if (!honeyToken) {
      throw new NotFoundError({ message: `Honey token with ID "${honeyTokenId}" not found` });
    }

    const [folderWithEnv] = await folderDAL.findSecretPathByFolderIds(honeyToken.projectId, [honeyToken.folderId]);
    const { permission: eventsPermission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: honeyToken.projectId
    });
    eventsPermission.assert({
      action: ProjectPermissionHoneyTokenActions.Read,
      subject: ProjectPermissionSub.HoneyTokens,
      fields: {
        environment: folderWithEnv?.environmentSlug ?? "",
        secretPath: folderWithEnv?.path ?? "/"
      }
    });

    const since = honeyToken.lastResetAt ?? undefined;

    const [events, totalCount] = await Promise.all([
      honeyTokenEventDAL.findByHoneyTokenId(honeyTokenId, { since, offset, limit }),
      honeyTokenEventDAL.countByHoneyTokenId(honeyTokenId, since)
    ]);

    return { events, totalCount };
  };

  // Creates the OpenAI project a honey token will hold its key in and queues its lockdown.
  const createOpenAIProject = async (
    {
      projectId,
      environment,
      secretPath,
      connectionId,
      name
    }: { projectId: string; environment: string; secretPath: string; connectionId: string; name: string },
    actor: TActorContext
  ) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionHoneyTokenActions.Create,
      subject: ProjectPermissionSub.HoneyTokens,
      fields: { environment, secretPath: prefixWithSlash(removeTrailingSlash(secretPath)) }
    });

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.HoneyTokens)) {
      throw new BadRequestError({
        message: "Failed to create the OpenAI project due to plan restriction. Upgrade plan to use honey tokens."
      });
    }

    const appConnection = await $getOrgAppConnection({ type: HoneyTokenType.OpenAI, projectId, actor })(connectionId);
    const adminApiKey = getOpenAIHoneyTokenAdminApiKey(appConnection);

    let project: { id: string; name: string };
    try {
      project = await createOpenAIProjectWithAdminKey(adminApiKey, toOpenAIHoneyTokenProjectName(name));
    } catch (error) {
      throw new BadRequestError({
        message: `Failed to create the OpenAI project with the selected connection: ${getOpenAIErrorMessage(error)}`
      });
    }

    // The project already exists in OpenAI, so failing now would only make a retry create a second one. The first
    // poll after a token is created in it locks it down.
    await queueOpenAIHoneyTokenProjectLockdown(queueService, {
      orgId: actor.org.id,
      connectionId,
      projectId: project.id
    }).catch((error: unknown) =>
      logger.error(error, `honey-token-openai: failed to queue the project lockdown [projectId=${project.id}]`)
    );

    return { project, connection: { id: appConnection.id, name: appConnection.name } };
  };

  const listOpenAIProjects = async (
    { projectId, connectionId }: { projectId: string; connectionId: string },
    actor: TActorContext
  ) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionHoneyTokenActions.Create,
      subject: ProjectPermissionSub.HoneyTokens
    });

    const appConnection = await $getOrgAppConnection({ type: HoneyTokenType.OpenAI, projectId, actor })(connectionId);
    try {
      return { projects: await listOpenAIHoneyTokenProjects(getOpenAIHoneyTokenAdminApiKey(appConnection)) };
    } catch (error) {
      throw new BadRequestError({
        message: `Failed to list the OpenAI projects with the selected connection: ${getOpenAIErrorMessage(error)}`
      });
    }
  };

  return {
    create,
    createOpenAIProject,
    listOpenAIProjects,
    updateHoneyToken,
    revokeHoneyToken,
    deleteHoneyToken,
    resetHoneyToken,
    getCredentials,
    getHoneyTokenById,
    getHoneyTokenEvents,
    getDashboardHoneyTokenCount,
    getOrgHoneyTokenLimit,
    getDashboardHoneyTokens,
    handleTrigger,
    recordTrigger
  };
};
