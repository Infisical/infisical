import { Knex } from "knex";
import { z } from "zod";

import { ProjectMembershipRole, SecretsV2Schema, SecretType, TableName, TSecretsV2 } from "@app/db/schemas";
import { Actor } from "@app/domains/platform/access-control/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  ProjectPermission,
  ProjectPermissionCommitsActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { SecretReadAccess, TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { ProjectEvents } from "@app/ee/services/project-events/project-events-types";
import { TSecretChangePolicyServiceFactory } from "@app/ee/services/secret-change-policy/secret-change-policy-service";
import { TSecretChangeRequestServiceFactory } from "@app/ee/services/secret-change-request/secret-change-request-service";
import { scanSecretPolicyViolations } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-fns";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { compressZstd, decompressZstd } from "@app/lib/compression";
import { getConfig } from "@app/lib/config/env";
import { generateCacheKeyFromBuffer, generateCacheKeyFromData } from "@app/lib/crypto/cache";
import { utcDayStamp } from "@app/lib/dates";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import {
  BadRequestError,
  ForbiddenRequestError,
  NotFoundError,
  ServerBusyError,
  throwIfClientDisconnected
} from "@app/lib/errors";
import { canonicalizeSecretPath, diff, groupBy, takeDistinctKeyScanWindow, unique } from "@app/lib/fn";
import { setKnexStringValue } from "@app/lib/knex";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { dataKeysOn } from "@app/lib/knex/kms-core-tx";
import { logger } from "@app/lib/logger";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import {
  recordSecretCacheAccessMetric,
  recordSecretCacheWriteMetric,
  recordSecretOperationDuration,
  recordSecretReadBytesMetric,
  recordSecretReadMetric,
  recordSecretWriteMetric,
  SecretCacheAccessResult,
  SecretEtagMissReason
} from "@app/lib/telemetry/metrics";

import { TCommitResourceChangeDTO, TFolderCommitServiceFactory } from "../folder-commit/folder-commit-service";
import { TOrgDALFactory } from "../org/org-dal";
import { TProjectEnvDALFactory } from "../project-env/project-env-dal";
import { TProjectFolderGrantDALFactory } from "../project-folder-grant/project-folder-grant-dal";
import { TProjectDALFactory } from "../project/project-dal";
import { TReminderServiceFactory } from "../reminder/reminder-types";
import { TResourceMetadataDALFactory } from "../resource-metadata/resource-metadata-dal";
import { ResourceMetadataWithEncryptionDTO } from "../resource-metadata/resource-metadata-schema";
import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretImportVersionServiceFactory } from "../secret-import-version/secret-import-version-service";
import { TSecretImportDALFactory } from "../secret-import/secret-import-dal";
import {
  countImportedSecrets,
  fnSecretsV2FromImports,
  getImportedSecretsSizeKey
} from "../secret-import/secret-import-fns";
import { TSecretTagDALFactory } from "../secret-tag/secret-tag-dal";
import {
  describeSecretValidationFailures,
  SecretValidationError
} from "../secret-validation-rule/secret-validation-rule-errors";
import { TSecretValidationRuleServiceFactory } from "../secret-validation-rule/secret-validation-rule-service";
import { TValidateSecretsDTO } from "../secret-validation-rule/secret-validation-rule-types";
import { INFISICAL_SECRET_VALUE_HIDDEN_MASK } from "../secret/secret-fns";
import { TSecretQueueFactory } from "../secret/secret-queue";
import {
  PersonalOverridesBehavior,
  SecretImportReferencesBehavior,
  SecretSortField,
  TGetASecretByIdDTO,
  TRedactSecretVersionValueDTO
} from "../secret/secret-types";
import { secretMetadataServiceFactory } from "./secret-metadata-service";
import { expandSecretReferencesFactory, getAllSecretReferences } from "./secret-reference-fns";
import {
  assertRewrittenSecretsWithinSizeLimits,
  secretReadPayloadBytes,
  startDeferredFolderSizeCheck,
  TRewrittenSecret
} from "./secret-size-limit-fns";
import {
  LARGE_SECRET_CACHE_LOG_BYTES,
  MAX_SECRET_CACHE_BYTES,
  SECRET_DAL_TTL,
  TSecretV2BridgeDALFactory
} from "./secret-v2-bridge-dal";
import {
  createFetchFolderSecretsWithImports,
  createRelativeImportExpander,
  expandSecretReferencesGroupedByPath,
  fnSecretBulkDelete,
  fnSecretBulkInsert,
  fnSecretBulkUpdate,
  fnSecretMoveInTransaction,
  fnUpdateSecretLinkedReferences,
  queueDeferredReferenceSyncs,
  recursivelyGetSecretPaths,
  reshapeBridgeSecret
} from "./secret-v2-bridge-fns";
import {
  SecretUpdateMode,
  TBackFillSecretReferencesDTO,
  TCreateManySecretDTO,
  TCreateSecretDTO,
  TDeleteManySecretDTO,
  TDeleteSecretDTO,
  TDispatchSecretCreateSideEffectsDTO,
  TDispatchSecretMoveSideEffectsDTO,
  TGetASecretDTO,
  TGetSecretKeyEnvironmentsDTO,
  TGetSecretReferencesTreeDTO,
  TGetSecretsDTO,
  TGetSecretsMultiEnvDTO,
  TGetSecretsRawByFolderMappingsDTO,
  TGetSecretVersionsDTO,
  TMoveSecretsDTO,
  TSecretReference,
  TUpdateManySecretDTO,
  TUpdateSecretDTO
} from "./secret-v2-bridge-types";
import { TSecretVersionV2DALFactory } from "./secret-version-dal";
import { TSecretVersionV2TagDALFactory } from "./secret-version-tag-dal";
import { prepareSecretWriteCiphers } from "./secret-write-cipher-fns";

type SecretMetricOp = {
  duration: "read" | "write";
  write?: "create" | "update" | "delete";
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const withSecretMetrics = <T extends (...args: any[]) => Promise<any>>(fn: T, op: SecretMetricOp): T =>
  (async (...args: Parameters<T>) => {
    const startTime = performance.now();
    let success = false;
    try {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const result = await fn(...args);
      success = true;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return
      return result;
    } finally {
      recordSecretOperationDuration({ startTime, operation: op.duration, outcome: success ? "success" : "failure" });
      if (success && op.write) recordSecretWriteMetric({ operation: op.write });
    }
  }) as T;

type TSecretV2BridgeServiceFactoryDep = {
  secretDAL: TSecretV2BridgeDALFactory;
  projectDAL: Pick<TProjectDALFactory, "findById" | "find">;
  secretVersionDAL: TSecretVersionV2DALFactory;
  kmsDataKeyService: TKmsDataKeyService;
  secretVersionTagDAL: Pick<TSecretVersionV2TagDALFactory, "insertMany">;
  secretTagDAL: TSecretTagDALFactory;
  secretsPermissionService: TSecretsPermissionService;
  folderCommitService: Pick<TFolderCommitServiceFactory, "createCommit">;
  eventEmitter: TEventEmitter;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "findOne" | "findBySlugs">;
  folderDAL: Pick<
    TSecretFolderDALFactory,
    | "findBySecretPath"
    | "updateById"
    | "findById"
    | "findByManySecretPath"
    | "find"
    | "findBySecretPathMultiEnv"
    | "findSecretPathByFolderIds"
  >;
  secretImportDAL: Pick<TSecretImportDALFactory, "find" | "findByFolderIds" | "findByIds">;
  secretImportVersionService: Pick<
    TSecretImportVersionServiceFactory,
    | "getSecretsFromPinnedImports"
    | "findUnpinnedImportsInPinnedChains"
    | "findImportsHeldByChangePolicy"
    | "pinCreatedSecrets"
    | "movePinsOfUpdatedSecrets"
    | "removePinsOfDeletedSecrets"
    | "syncPinnedImportDestinations"
  >;
  secretQueueService: Pick<TSecretQueueFactory, "syncSecrets" | "handleSecretReminder" | "removeSecretReminder">;
  secretChangePolicyService: Pick<TSecretChangePolicyServiceFactory, "getSecretApprovalPolicy">;
  secretChangeRequestService: Pick<TSecretChangeRequestServiceFactory, "createSecretApprovalRequestV2Bridge">;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "insertMany" | "delete">;
  keyStore: Pick<
    TKeyStoreFactory,
    | "getItemPrimary"
    | "getItem"
    | "getItemBuffer"
    | "setExpiry"
    | "setItemWithExpiry"
    | "deleteItem"
    | "pgGetIntItem"
    | "hashGet"
    | "hashSet"
  >;
  reminderService: Pick<
    TReminderServiceFactory,
    "prepareReminder" | "applyReminder" | "createReminder" | "getReminder" | "moveReminders" | "copyReminders"
  >;
  secretValidationRuleService: Pick<TSecretValidationRuleServiceFactory, "validateSecrets">;
  projectFolderGrantDAL: Pick<TProjectFolderGrantDALFactory, "find">;
  orgDAL: Pick<TOrgDALFactory, "findOrgById">;
};

export type TSecretV2BridgeServiceFactory = ReturnType<typeof secretV2BridgeServiceFactory>;

/*
 * This service is a bridge from our old architecture towards the new architecture
 */
export const secretV2BridgeServiceFactory = ({
  secretDAL,
  projectDAL,
  projectEnvDAL,
  secretTagDAL,
  secretVersionDAL,
  folderCommitService,
  eventEmitter,
  folderDAL,
  secretsPermissionService,
  secretQueueService,
  secretImportDAL,
  secretImportVersionService,
  secretVersionTagDAL,
  secretChangePolicyService,
  secretChangeRequestService,
  kmsDataKeyService,
  resourceMetadataDAL,
  keyStore,
  reminderService,
  secretValidationRuleService,
  projectFolderGrantDAL,
  orgDAL
}: TSecretV2BridgeServiceFactoryDep) => {
  // Which secret already holds a duplicated value is only named to a writer who may read there, so the
  // message is resolved against their permission rather than formatted inside validation.
  const $validateSecrets = async (dto: TValidateSecretsDTO, permission: ProjectPermission, tx?: Knex) => {
    try {
      await secretValidationRuleService.validateSecrets(dto, tx);
    } catch (error) {
      if (!(error instanceof SecretValidationError)) throw error;

      throw new BadRequestError({
        message: describeSecretValidationFailures(error.failures, (environment, secretPath) =>
          permission.can({
            action: ProjectPermissionSecretActions.DescribeSecret,
            subject: ProjectPermissionSub.Secrets,
            fields: { environment, secretPath }
          })
        )
      });
    }
  };

  const { getSecretMetadata } = secretMetadataServiceFactory({
    secretsPermissionService,
    folderDAL,
    projectEnvDAL,
    projectDAL,
    secretDAL,
    keyStore
  });
  const $validateSecretReferences = async (
    projectId: string,
    permission: ProjectPermission,
    references: ReturnType<typeof getAllSecretReferences>["nestedReferences"],
    tx?: Knex
  ) => {
    // Cross-project refs are authorized at resolution time via project grants — skip them here
    const sameProjReferences = unique(
      references.filter((el) => !el.targetProjectSlug),
      (el) => `${el.environment}\n${el.secretPath}\n${el.secretKey}`
    );
    if (!sameProjReferences.length) return;

    const uniqueReferenceEnvironmentSlugs = Array.from(new Set(sameProjReferences.map((el) => el.environment)));
    const referencesEnvironments = await projectEnvDAL.findBySlugs(projectId, uniqueReferenceEnvironmentSlugs, tx);

    // Filter out references to non-existent environments
    const envIdBySlug = new Map(referencesEnvironments.map((env) => [env.slug, env.id]));
    const validEnvironmentReferences = sameProjReferences.filter((el) => envIdBySlug.has(el.environment));

    if (validEnvironmentReferences.length === 0) return;

    const toLocationKey = (envId: string, secretPath: string) => `${envId}\n${secretPath}`;
    const referencedLocations = unique(
      validEnvironmentReferences.map((el) => ({
        secretPath: el.secretPath,
        envId: envIdBySlug.get(el.environment) as string
      })),
      (el) => toLocationKey(el.envId, el.secretPath)
    );
    const referredFolders = await folderDAL.findByManySecretPath(referencedLocations, tx);

    const folderIdByLocation = new Map<string, string>();
    referencedLocations.forEach((location, index) => {
      const folder = referredFolders[index];
      if (folder) folderIdByLocation.set(toLocationKey(location.envId, location.secretPath), folder.id);
    });

    // Find only references that have valid folders (don't throw for missing paths)
    const referenceByFolderKey = new Map<
      string,
      { folderId: string; reference: (typeof validEnvironmentReferences)[number] }
    >();
    validEnvironmentReferences.forEach((reference) => {
      const folderId = folderIdByLocation.get(
        toLocationKey(envIdBySlug.get(reference.environment) as string, reference.secretPath)
      );
      if (folderId) referenceByFolderKey.set(`${folderId}\n${reference.secretKey}`, { folderId, reference });
    });

    if (referenceByFolderKey.size === 0) return;

    const referredSecrets = await secretDAL.findTagsByFolderKeys(
      [...referenceByFolderKey.values()].map(({ folderId, reference }) => ({ folderId, key: reference.secretKey })),
      tx
    );

    // Only check permissions for secrets that actually exist
    referredSecrets.forEach((secret) => {
      const { reference } = referenceByFolderKey.get(`${secret.folderId}\n${secret.key}`) ?? {};
      if (reference) {
        SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
          environment: reference.environment,
          secretPath: reference.secretPath,
          secretName: reference.secretKey,
          secretTags: secret.tags?.map((i) => i.slug)
        });
      }
    });

    return referredSecrets;
  };

  const createSecret = async ({
    actor,
    environment,
    projectId,
    secretPath,
    secretMetadata,
    ...inputSecret
  }: TCreateSecretDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    if (
      permission.hasProjectEnforcement({ name: "enforceEncryptedSecretManagerSecretMetadata" }) &&
      secretMetadata?.some((meta) => !meta.isEncrypted)
    ) {
      throw new BadRequestError({
        message: "Encrypted secret metadata is enforced for this project. Cannot create unencrypted secret metadata."
      });
    }

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`,
        name: "CreateSecret"
      });
    const folderId = folder.id;

    if (ActorType.USER !== actor.principal.type && inputSecret.type === SecretType.Personal) {
      throw new BadRequestError({ message: "Must be user to create personal secret" });
    }

    const doesSecretExist = await secretDAL.findOne({
      key: inputSecret.secretName,
      type: SecretType.Shared,
      folderId
    });
    if (inputSecret.type === SecretType.Shared && doesSecretExist)
      throw new BadRequestError({
        message: `Secret '${inputSecret.secretName}' already exists in path '${secretPath}' of environment '${environment}'`
      });

    // if user creating personal check its shared also exist
    if (inputSecret.type === SecretType.Personal && !doesSecretExist) {
      throw new BadRequestError({
        message: "Failed to create personal secret override for no corresponding shared secret"
      });
    }

    // validate tags
    // fetch all tags and if not same count throw error meaning one was invalid tags
    const tags = inputSecret.tagIds ? await secretTagDAL.find({ projectId, $in: { id: inputSecret.tagIds } }) : [];
    if ((inputSecret.tagIds || []).length !== tags.length)
      throw new NotFoundError({ message: `Tag not found. Found ${tags.map((el) => el.slug).join(",")}` });

    const { secretName, type, ...inputSecretData } = inputSecret;

    if (type === SecretType.Personal) {
      // personal overrides are only visible to their owner, so describe access on the secret suffices to manage them
      SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
        environment,
        secretPath,
        secretName,
        secretTags: doesSecretExist?.tags?.map((el) => el.slug)
      });
    } else {
      permission.assert({
        action: ProjectPermissionSecretActions.Create,
        subject: ProjectPermissionSub.Secrets,
        fields: {
          environment,
          secretPath,
          secretName,
          secretTags: tags?.map((el) => el.slug)
        }
      });
    }

    const project = await requestMemoize(requestMemoKeys.projectFindById(projectId), () =>
      projectDAL.findById(projectId)
    );
    await scanSecretPolicyViolations(
      projectId,
      secretPath,
      [
        {
          secretKey: inputSecret.secretName,
          secretValue: inputSecret.secretValue
        }
      ],
      project.secretDetectionIgnoreValues || []
    );

    await $validateSecrets(
      {
        projectId,
        environment,
        envId: folder.envId,
        secretPath,
        secrets: [{ key: inputSecret.secretName, value: inputSecret.secretValue }]
      },
      permission
    );

    const { nestedReferences, localReferences } = getAllSecretReferences(inputSecret.secretValue);
    const allSecretReferences = nestedReferences.concat(
      localReferences.map((el) => ({ secretKey: el, secretPath, environment }))
    );

    await $validateSecretReferences(projectId, permission, allSecretReferences);

    const ciphers = await prepareSecretWriteCiphers({ kmsDataKeyService, projectId, orgId: actor.org.id });
    const { encryptor: secretManagerEncryptor } = ciphers.secretManager;
    const { blindIndexer } = ciphers;
    const blindIndexes = await (inputSecretData.secretValue
      ? blindIndexer.generateBlindIndexes(Buffer.from(inputSecretData.secretValue))
      : null);
    let pinnedImportIds: string[] = [];
    const secret = await secretDAL.transaction(async (tx) => {
      const [createdSecret] = await fnSecretBulkInsert({
        folderId,
        eventEmitter,
        eventScope: { projectId, environment, secretPath: folder.path },
        orgId: actor.org.id,
        inputSecrets: [
          {
            version: 1,
            type,
            encryptedComment: setKnexStringValue(
              inputSecretData.secretComment,
              (value) => secretManagerEncryptor({ plainText: Buffer.from(value) }).cipherTextBlob
            ),
            encryptedValue: inputSecretData.secretValue
              ? secretManagerEncryptor({ plainText: Buffer.from(inputSecretData.secretValue) }).cipherTextBlob
              : undefined,
            blindIndexes,
            skipMultilineEncoding: inputSecretData.skipMultilineEncoding,
            key: secretName,
            userId: inputSecret.type === SecretType.Personal ? actor.principal.id : null,
            tagIds: inputSecret.tagIds,
            references: nestedReferences,
            secretMetadata: secretMetadata?.map(({ key, value, isEncrypted }) => ({
              key,
              ...(isEncrypted
                ? { encryptedValue: secretManagerEncryptor({ plainText: Buffer.from(value) }).cipherTextBlob }
                : { value })
            }))
          }
        ],
        resourceMetadataDAL,
        secretDAL,
        secretVersionDAL,
        folderCommitService,
        secretTagDAL,
        secretVersionTagDAL,
        actor: {
          type: actor.principal.type,
          actorId: actor.principal.id
        },
        tx
      });

      if (createdSecret.type === SecretType.Shared) {
        pinnedImportIds = await secretImportVersionService.pinCreatedSecrets(
          {
            sourceFolder: { id: folderId, envId: folder.envId, path: folder.path },
            secretIds: [createdSecret.id],
            projectId,
            actor: actor.principal.type
          },
          tx
        );
      }

      await secretDAL.invalidateSecretCacheByProjectId(projectId, tx);
      return createdSecret;
    });

    if (inputSecret.secretReminderRepeatDays) {
      await reminderService.createReminder({
        actor,
        reminder: {
          secretId: secret.id,
          message: inputSecret.secretReminderNote,
          repeatDays: inputSecret.secretReminderRepeatDays
        }
      });
    }

    if (inputSecret.type === SecretType.Shared) {
      await secretQueueService.syncSecrets({
        secretPath,
        orgId: actor.org.id,
        actorId: actor.principal.id,
        actor: actor.principal.type,
        projectId,
        environmentSlug: folder.environment.slug,
        environmentName: folder.environment.name,
        events: [
          {
            type: ProjectEvents.SecretCreate,
            environment: folder.environment.slug,
            secretPath,
            projectId,
            secretKeys: [secret.key]
          }
        ]
      });
      await secretImportVersionService.syncPinnedImportDestinations({
        projectId,
        orgId: actor.org.id,
        actor: actor.principal.type,
        actorId: actor.principal.id,
        secretImportIds: pinnedImportIds
      });
    }

    return reshapeBridgeSecret(
      projectId,
      environment,
      secretPath,
      {
        ...secret,
        value: inputSecret.secretValue,
        comment: inputSecret.secretComment || "",
        secretMetadata: undefined
      },
      false
    );
  };

  const updateSecret = async ({
    actor,
    environment,
    projectId,
    secretPath,
    secretMetadata,
    ...inputSecret
  }: TUpdateSecretDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    if (
      permission.hasProjectEnforcement({ name: "enforceEncryptedSecretManagerSecretMetadata" }) &&
      secretMetadata?.some((meta) => !meta.isEncrypted)
    ) {
      throw new BadRequestError({
        message: "Encrypted secret metadata is enforced for this project. Cannot create unencrypted secret metadata."
      });
    }

    if (inputSecret.newSecretName === "") {
      throw new BadRequestError({ message: "New secret name cannot be empty" });
    }

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`,
        name: "UpdateSecret"
      });
    const folderId = folder.id;

    if (ActorType.USER !== actor.principal.type && inputSecret.type === SecretType.Personal) {
      throw new BadRequestError({ message: "Must be user to create personal secret" });
    }

    if (inputSecret.newSecretName && inputSecret.type === SecretType.Personal) {
      throw new BadRequestError({ message: "Personal secret cannot change the key name" });
    }

    let secret;
    let secretId: string;
    if (inputSecret.type === SecretType.Personal) {
      const sharedSecretForOverride = await secretDAL.findOne({
        key: inputSecret.secretName,
        type: SecretType.Shared,
        folderId
      });

      // personal overrides are only visible to their owner, so describe access on the secret suffices to manage them
      SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
        environment,
        secretPath,
        secretName: inputSecret.secretName,
        secretTags: sharedSecretForOverride?.tags?.map((el) => el.slug)
      });

      const personalSecretToModify = await secretDAL.findOne({
        key: inputSecret.secretName,
        type: SecretType.Personal,
        folderId,
        userId: actor.principal.id
      });
      if (!personalSecretToModify)
        throw new NotFoundError({ message: `Personal secret with name ${inputSecret.secretName} not found` });
      secretId = personalSecretToModify.id;
      secret = personalSecretToModify;
    } else {
      const sharedSecretToModify = await secretDAL.findOne({
        key: inputSecret.secretName,
        type: SecretType.Shared,
        folderId
      });
      if (!sharedSecretToModify)
        throw new NotFoundError({ message: `Secret with name ${inputSecret.secretName} not found` });
      if (sharedSecretToModify.isHoneyTokenSecret || sharedSecretToModify.isRotatedSecret) {
        if (inputSecret.newSecretName || inputSecret.secretValue) {
          throw new BadRequestError({
            message: `Cannot update ${sharedSecretToModify.isHoneyTokenSecret ? "honey token" : "rotated"} secret name or value`
          });
        }
      }

      secretId = sharedSecretToModify.id;
      secret = sharedSecretToModify;
    }

    if (secret.type !== SecretType.Personal)
      permission.assert({
        action: ProjectPermissionSecretActions.Edit,
        subject: ProjectPermissionSub.Secrets,
        fields: {
          environment,
          secretPath,
          secretName: inputSecret.secretName,
          secretTags: secret.tags.map((el) => el.slug)
        }
      });

    // validate tags
    // fetch all tags and if not same count throw error meaning one was invalid tags
    const newTags = inputSecret.tagIds ? await secretTagDAL.find({ projectId, $in: { id: inputSecret.tagIds } }) : [];
    if ((inputSecret.tagIds || []).length !== newTags.length)
      throw new NotFoundError({ message: `Tag not found. Found ${newTags.map((el) => el.slug).join(",")}` });

    const tagsToCheck = inputSecret.tagIds ? newTags : secret.tags;

    // now check with new ids
    if (secret.type !== SecretType.Personal)
      permission.assert({
        action: ProjectPermissionSecretActions.Edit,
        subject: ProjectPermissionSub.Secrets,
        fields: {
          environment,
          secretPath,
          secretName: inputSecret.secretName,
          ...(tagsToCheck.length && {
            secretTags: tagsToCheck.map((el) => el.slug)
          })
        }
      });

    if (inputSecret.newSecretName) {
      const doesNewNameSecretExist = await secretDAL.findOne({
        key: inputSecret.newSecretName,
        type: SecretType.Shared,
        folderId
      });
      if (doesNewNameSecretExist) throw new BadRequestError({ message: "Secret with the new name already exists" });
      permission.assert({
        action: ProjectPermissionSecretActions.Edit,
        subject: ProjectPermissionSub.Secrets,
        fields: {
          environment,
          secretPath,
          secretName: inputSecret.newSecretName,
          ...(tagsToCheck.length && {
            secretTags: tagsToCheck.map((el) => el.slug)
          })
        }
      });
    }

    const { secretName, secretValue } = inputSecret;

    if (secretValue) {
      const project = await requestMemoize(requestMemoKeys.projectFindById(projectId), () =>
        projectDAL.findById(projectId)
      );
      await scanSecretPolicyViolations(
        projectId,
        secretPath,
        [
          {
            secretKey: inputSecret.newSecretName || secretName,
            secretValue
          }
        ],
        project.secretDetectionIgnoreValues || []
      );
    }

    // Validate against secret validation rules (key rename and/or value change)
    const finalKey = inputSecret.newSecretName || secretName;
    if (secretValue || inputSecret.newSecretName) {
      await $validateSecrets(
        {
          projectId,
          environment,
          envId: folder.envId,
          secretPath,
          secrets: [{ key: finalKey, value: secretValue, secretId }]
        },
        permission
      );
    }

    if (secretValue) {
      const { nestedReferences, localReferences } = getAllSecretReferences(secretValue);
      const allSecretReferences = nestedReferences.concat(
        localReferences.map((el) => ({ secretKey: el, secretPath, environment }))
      );
      await $validateSecretReferences(projectId, permission, allSecretReferences);
    }

    const ciphers = await prepareSecretWriteCiphers({ kmsDataKeyService, projectId, orgId: actor.org.id });
    const { encryptor: secretManagerEncryptor, decryptor: secretManagerDecryptor } = ciphers.secretManager;
    const { blindIndexer } = ciphers;
    const encryptedValue =
      typeof secretValue === "string"
        ? {
            encryptedValue: secretManagerEncryptor({ plainText: Buffer.from(secretValue) }).cipherTextBlob,
            references: getAllSecretReferences(secretValue).nestedReferences,
            blindIndexes: await blindIndexer.generateBlindIndexes(Buffer.from(secretValue))
          }
        : {};

    if (secretValue) {
      const { nestedReferences, localReferences } = getAllSecretReferences(secretValue);
      const allSecretReferences = nestedReferences.concat(
        localReferences.map((el) => ({ secretKey: el, secretPath, environment }))
      );
      await $validateSecretReferences(projectId, permission, allSecretReferences);
    }

    // The secret and its reminder are one change: the reminder is checked before anything is written, then
    // written in the secret's transaction, so either both land or neither does.
    const preparedReminder = inputSecret.secretReminderRepeatDays
      ? await reminderService.prepareReminder({
          actor,
          reminder: {
            secretId,
            message: inputSecret.secretReminderNote,
            repeatDays: inputSecret.secretReminderRepeatDays,
            recipients: inputSecret.secretReminderRecipients
          }
        })
      : undefined;

    // A rename rewrites the references to it afterwards, which can shrink the folder again, so the folder is checked
    // once both ran.
    const isSharedRename = Boolean(inputSecret.newSecretName && inputSecret.type === SecretType.Shared);
    const referenceSyncs: Parameters<TSecretQueueFactory["syncSecrets"]>[0][] = [];
    let pinnedImportIds: string[] = [];
    const updatedSecret = await secretDAL.transaction(async (tx) => {
      const finishFolderSizeCheck = isSharedRename
        ? await startDeferredFolderSizeCheck(() => secretDAL.sumSecretBytesInFolder(folderId, tx), {
            environment,
            secretPath: folder.path
          })
        : undefined;
      const modifiedSecretsInDB = await fnSecretBulkUpdate({
        deferFolderSizeCheck: isSharedRename,
        folderId,
        eventEmitter,
        eventScope: { projectId, environment, secretPath: folder.path },
        orgId: actor.org.id,
        resourceMetadataDAL,
        folderCommitService,
        inputSecrets: [
          {
            filter: { id: secretId },
            data: {
              encryptedComment: setKnexStringValue(
                inputSecret.secretComment,
                (value) => secretManagerEncryptor({ plainText: Buffer.from(value) }).cipherTextBlob
              ),
              skipMultilineEncoding: inputSecret.skipMultilineEncoding,
              key: inputSecret.newSecretName || secretName,
              tags: inputSecret.tagIds,
              // metadata: secretMetadata ? JSON.stringify(secretMetadata) : [],
              secretMetadata: secretMetadata?.map(({ key, value, isEncrypted }) => ({
                key,
                ...(isEncrypted
                  ? { encryptedValue: secretManagerEncryptor({ plainText: Buffer.from(value) }).cipherTextBlob }
                  : { value })
              })),
              ...encryptedValue
            }
          }
        ],
        secretDAL,
        secretVersionDAL,
        secretTagDAL,
        secretVersionTagDAL,
        actor: {
          type: actor.principal.type,
          actorId: actor.principal.id
        },
        tx
      });

      if (isSharedRename && inputSecret.newSecretName) {
        const referenceRewrites = new Map<string, TRewrittenSecret>();
        await fnUpdateSecretLinkedReferences({
          orgId: actor.org.id,
          projectId,
          environment,
          secretPath,
          folderId,
          oldSecretKey: secretName,
          newSecretKey: inputSecret.newSecretName,
          secretId,
          secretDAL,
          secretVersionDAL,
          folderCommitService,
          folderDAL,
          secretQueueService,
          eventEmitter,
          encryptor: ({ plainText }) => secretManagerEncryptor({ plainText }),
          decryptor: ({ cipherTextBlob }) => secretManagerDecryptor({ cipherTextBlob }),
          blindIndexer,
          tx,
          deferredSyncs: referenceSyncs,
          collectRewrites: referenceRewrites
        });
        await assertRewrittenSecretsWithinSizeLimits({
          rewrites: referenceRewrites.values(),
          deferredFolderIds: [folderId],
          sumSecretBytesInFolder: (rewrittenFolderId) => secretDAL.sumSecretBytesInFolder(rewrittenFolderId, tx)
        });
      }
      if (finishFolderSizeCheck) await finishFolderSizeCheck();

      if (preparedReminder) await reminderService.applyReminder(preparedReminder, tx);

      pinnedImportIds = await secretImportVersionService.movePinsOfUpdatedSecrets(
        {
          sourceFolderId: folderId,
          secretIds: modifiedSecretsInDB.filter((el) => el.type === SecretType.Shared).map((el) => el.id),
          projectId,
          actor: actor.principal.type
        },
        tx
      );

      await secretDAL.invalidateSecretCacheByProjectId(projectId, tx);
      return modifiedSecretsInDB;
    });

    await queueDeferredReferenceSyncs(secretQueueService, referenceSyncs);

    if (inputSecret.type === SecretType.Shared) {
      await secretQueueService.syncSecrets({
        secretPath,
        actorId: actor.principal.id,
        actor: actor.principal.type,
        projectId,
        orgId: actor.org.id,
        environmentSlug: folder.environment.slug,
        environmentName: folder.environment.name,
        events: [
          {
            type: ProjectEvents.SecretUpdate,
            environment: folder.environment.slug,
            secretPath,
            projectId,
            secretKeys: [secret.key]
          }
        ]
      });
      await secretImportVersionService.syncPinnedImportDestinations({
        projectId,
        orgId: actor.org.id,
        actor: actor.principal.type,
        actorId: actor.principal.id,
        secretImportIds: pinnedImportIds
      });
    }

    const secretValueHidden = !SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
      environment,
      secretPath,
      secretName: inputSecret.secretName,
      ...(tagsToCheck.length && {
        secretTags: tagsToCheck.map((el) => el.slug)
      })
    });

    return reshapeBridgeSecret(
      projectId,
      environment,
      secretPath,
      {
        ...updatedSecret[0],
        value: inputSecret.secretValue || "",
        comment: inputSecret.secretComment || "",
        secretMetadata: undefined
      },
      secretValueHidden,
      actor.principal.id
    );
  };

  const deleteSecret = async ({ actor, environment, projectId, secretPath, ...inputSecret }: TDeleteSecretDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`,
        name: "DeleteSecret"
      });
    const folderId = folder.id;

    if (ActorType.USER !== actor.principal.type && inputSecret.type === SecretType.Personal) {
      throw new BadRequestError({ message: "Must be user to delete personal secret" });
    }

    const secretToDelete = await secretDAL.findOne({
      key: inputSecret.secretName,
      folderId,
      type: inputSecret.type,
      ...(inputSecret.type === SecretType.Personal && { userId: actor.principal.id })
    });
    if (!secretToDelete) throw new NotFoundError({ message: "Secret not found" });
    if (inputSecret.type === SecretType.Shared) {
      if (secretToDelete.isHoneyTokenSecret)
        throw new BadRequestError({ message: "Cannot delete honey token secrets" });
    }

    if (inputSecret.type === SecretType.Personal) {
      // check the shared secret that this personal secret overrides to get the tags
      const sharedSecretForOverride = await secretDAL.findOne({
        key: inputSecret.secretName,
        type: SecretType.Shared,
        folderId
      });

      // personal overrides are only visible to their owner, so describe access on the secret suffices to manage them
      SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
        environment,
        secretPath,
        secretName: inputSecret.secretName,
        secretTags: sharedSecretForOverride?.tags?.map((el) => el.slug)
      });
    }

    if (inputSecret.type === SecretType.Shared)
      permission.assert({
        action: ProjectPermissionSecretActions.Delete,
        subject: ProjectPermissionSub.Secrets,
        fields: {
          environment,
          secretPath,
          secretName: secretToDelete.key,
          secretTags: secretToDelete.tags?.map((el) => el.slug)
        }
      });

    try {
      let pinnedImportIds: string[] = [];
      const deletedSecret = await secretDAL.transaction(async (tx) => {
        const modifiedSecretsInDB = await fnSecretBulkDelete({
          projectId,
          folderId,
          eventEmitter,
          eventScope: { projectId, environment, secretPath: folder.path },
          actorId: actor.principal.id,
          actorType: actor.principal.type,
          folderCommitService,
          secretVersionDAL,
          secretDAL,
          secretQueueService,
          inputSecrets: [
            {
              type: inputSecret.type as SecretType,
              secretKey: inputSecret.secretName
            }
          ],
          tx
        });
        pinnedImportIds = await secretImportVersionService.removePinsOfDeletedSecrets(
          {
            secretIds: modifiedSecretsInDB.filter((el) => el.type === SecretType.Shared).map((el) => el.id),
            projectId,
            actor: actor.principal.type
          },
          tx
        );
        await secretDAL.invalidateSecretCacheByProjectId(projectId, tx);
        return modifiedSecretsInDB;
      });

      if (inputSecret.type === SecretType.Shared) {
        await secretQueueService.syncSecrets({
          secretPath,
          actorId: actor.principal.id,
          actor: actor.principal.type,
          projectId,
          orgId: actor.org.id,
          environmentSlug: folder.environment.slug,
          environmentName: folder.environment.name,
          events: [
            {
              type: ProjectEvents.SecretDelete,
              environment: folder.environment.slug,
              secretPath,
              projectId,
              secretKeys: [secretToDelete.key]
            }
          ]
        });
        await secretImportVersionService.syncPinnedImportDestinations({
          projectId,
          orgId: actor.org.id,
          actor: actor.principal.type,
          actorId: actor.principal.id,
          secretImportIds: pinnedImportIds
        });
      }

      const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
        type: KmsDataKey.SecretManager,
        projectId
      });

      const secretValueHidden = !SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
        environment,
        secretPath,
        secretName: secretToDelete.key,
        secretTags: secretToDelete.tags?.map((el) => el.slug)
      });

      // deleting a shared secret cascades to every user's personal override, so the row to return must be
      // picked by id instead of trusting the order the delete happened to return rows in
      const deletedSecretRow = deletedSecret.find((el) => el.id === secretToDelete.id);
      if (!deletedSecretRow) throw new NotFoundError({ message: "Secret not found" });

      return reshapeBridgeSecret(
        projectId,
        environment,
        secretPath,
        {
          ...deletedSecretRow,
          value: deletedSecretRow.encryptedValue
            ? secretManagerDecryptor({ cipherTextBlob: deletedSecretRow.encryptedValue }).toString()
            : "",
          comment: deletedSecretRow.encryptedComment
            ? secretManagerDecryptor({ cipherTextBlob: deletedSecretRow.encryptedComment }).toString()
            : ""
        },
        secretValueHidden,
        actor.principal.id
      );
    } catch (err) {
      // deferred errors aren't return as DatabaseError
      const error = err as { code: string; table: string };
      if (
        error?.code === DatabaseErrorCode.ForeignKeyViolation &&
        error?.table === TableName.SecretRotationV2SecretMapping
      ) {
        throw new BadRequestError({ message: "Cannot delete rotated secrets" });
      }

      throw err;
    }
  };

  // get unique secrets count for multiple envs
  const getSecretsCountMultiEnv = async ({
    path,
    projectId,
    actor,
    environments,
    isInternal,
    ...params
  }: Pick<TGetSecretsDTO, "actor" | "path" | "projectId" | "search" | "tagSlugs"> & {
    environments: string[];
    isInternal?: boolean;
  }) => {
    if (!isInternal) {
      const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
      environments.forEach((environment) => {
        SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
          environment,
          secretPath: path
        });
      });
    }

    const folders = await folderDAL.findBySecretPathMultiEnv(projectId, environments, path);
    if (!folders.length) return 0;

    const count = await secretDAL.countByFolderIds(
      folders.map((folder) => folder.id),
      actor.principal.id,
      undefined,
      params
    );

    return count;
  };

  // get secret count for individual env
  const getSecretsCount = async ({
    path,
    environment,
    projectId,
    actor,
    ...params
  }: Pick<
    TGetSecretsDTO,
    "actor" | "path" | "projectId" | "tagSlugs" | "environment" | "search" | "excludeRotatedSecrets"
  >) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
      environment,
      secretPath: path
    });

    const folder = await folderDAL.findBySecretPath(projectId, environment, path);
    if (!folder) return 0;

    const count = await secretDAL.countByFolderIds([folder.id], actor.principal.id, undefined, params);

    return count;
  };

  const getSecretsByFolderMappings = async (
    {
      projectId,
      userId,
      filters,
      folderMappings,
      filterByAction = ProjectPermissionSecretActions.ReadValue
    }: TGetSecretsRawByFolderMappingsDTO,
    projectPermission: ProjectPermission
  ) => {
    const groupedFolderMappings = groupBy(folderMappings, (folderMapping) => folderMapping.folderId);

    const { limit } = filters;

    // findByFolderIds windows on distinct keys, so scan one key past the limit to tell a full window from a truncated one
    const scannedSecrets = await secretDAL.findByFolderIds({
      folderIds: folderMappings.map((folderMapping) => folderMapping.folderId),
      userId,
      tx: undefined,
      filters: limit ? { ...filters, limit: limit + 1 } : filters
    });

    const { items: secrets, isLimitReached } = takeDistinctKeyScanWindow(scannedSecrets, limit, (secret) => secret.key);

    const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });

    const decryptedSecrets = secrets
      .filter((el) =>
        SecretReadAccess.can(projectPermission, filterByAction, {
          environment: groupedFolderMappings[el.folderId][0].environment,
          secretPath: groupedFolderMappings[el.folderId][0].path,
          secretName: el.key,
          secretTags: el.tags.map((i) => i.slug)
        })
      )

      .map((secret) => {
        // Note(Daniel): This is only relevant if the filterAction isn't set to ReadValue. This is needed for the frontend.
        const secretValueHidden = !SecretReadAccess.can(projectPermission, ProjectPermissionSecretActions.ReadValue, {
          environment: groupedFolderMappings[secret.folderId][0].environment,
          secretPath: groupedFolderMappings[secret.folderId][0].path,
          secretName: secret.key,
          secretTags: secret.tags.map((i) => i.slug)
        });

        return reshapeBridgeSecret(
          projectId,
          groupedFolderMappings[secret.folderId][0].environment,
          groupedFolderMappings[secret.folderId][0].path,
          {
            ...secret,
            secretMetadata: secret.secretMetadata?.map((el) => ({
              isEncrypted: Boolean(el.encryptedValue),
              key: el.key,
              value: el.encryptedValue
                ? secretManagerDecryptor({ cipherTextBlob: el.encryptedValue }).toString()
                : el.value || ""
            })),
            value: secret.encryptedValue
              ? secretManagerDecryptor({ cipherTextBlob: secret.encryptedValue }).toString()
              : "",
            comment: secret.encryptedComment
              ? secretManagerDecryptor({ cipherTextBlob: secret.encryptedComment }).toString()
              : ""
          },
          secretValueHidden,
          userId
        );
      });

    return {
      secrets: decryptedSecrets,
      isLimitReached
    };
  };

  // get secrets for multiple envs
  const getSecretsMultiEnv = async ({
    path,
    environments,
    projectId,
    actor,
    isInternal,
    ...params
  }: TGetSecretsMultiEnvDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    if (!isInternal) {
      environments.forEach((environment) => {
        SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
          environment,
          secretPath: path
        });
      });
    }

    const folders = await folderDAL.findBySecretPathMultiEnv(projectId, environments, path);

    if (!folders.length) {
      return [];
    }

    const folderMappings = folders.map((folder) => ({
      folderId: folder.id,
      path,
      environment: folder.environment.slug
    }));

    const isTimestampSort =
      params.orderBy === SecretSortField.CreatedAt || params.orderBy === SecretSortField.UpdatedAt;
    const sortEnvironment = params.sortEnvironment ?? (environments.length === 1 ? environments[0] : undefined);
    if (isTimestampSort && !sortEnvironment) {
      throw new BadRequestError({
        message: "A sort environment is required for timestamp sorting when multiple environments are requested"
      });
    }

    const sortFolderIds = isTimestampSort
      ? folders.filter((folder) => folder.environment.slug === sortEnvironment).map((folder) => folder.id)
      : undefined;

    const { secrets } = await getSecretsByFolderMappings(
      {
        projectId,
        folderMappings,
        filters: { ...params, sortFolderIds },
        userId: actor.principal.id,
        filterByAction: ProjectPermissionSecretActions.DescribeSecret
      },
      permission
    );

    return secrets;
  };

  const getSecretKeyEnvironments = async ({
    actor,
    projectId,
    environments,
    path,
    secretKey
  }: TGetSecretKeyEnvironmentsDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    // the folder lookup ignores empty segments, so check permissions against the same canonical path
    const secretPath = `/${path.split("/").filter(Boolean).join("/")}`;
    const folders = await folderDAL.findBySecretPathMultiEnv(projectId, environments, secretPath);
    if (!folders.length) return [];

    const folderEnvironments = new Map(folders.map((folder) => [folder.id, folder.environment.slug]));
    const matches = await secretDAL.findSharedKeyInFolders({
      folderIds: folders.map((folder) => folder.id),
      key: secretKey
    });

    const existingEnvironments = new Set<string>();
    matches.forEach(({ folderId, tagSlugs }) => {
      const environment = folderEnvironments.get(folderId);
      if (
        environment &&
        SecretReadAccess.can(permission, ProjectPermissionSecretActions.DescribeSecret, {
          environment,
          secretPath,
          secretName: secretKey,
          secretTags: tagSlugs
        })
      ) {
        existingEnvironments.add(environment);
      }
    });

    return environments.filter((environment) => existingEnvironments.has(environment));
  };

  const getSecrets = async (dto: TGetSecretsDTO) => {
    const {
      path,
      environment,
      projectId,
      actor,
      secretImportReferencesBehavior,
      viewSecretValue,
      includeImports,
      recursive,
      expandSecretReferences: shouldExpandSecretReferences,
      expandPersonalOverrides,
      personalOverridesBehavior,
      throwOnMissingReadValuePermission = true,
      ifNoneMatch,
      abortSignal,
      onSecretReferenced,
      secretReadSlot,
      ...params
    } = dto;
    const { principal } = actor;
    const actorId = principal.id;
    const actorOrgId = actor.org.id;

    let permissionFingerprint = "";

    if (principal.type === ActorType.USER || principal.type === ActorType.IDENTITY) {
      const grantActor = Actor.fromPrincipal(principal, { projectId });
      // The fingerprint of the permission this request is answered with, read from the permission cache's own
      // marker. It gates only the ETag cache; the real check is still getSecretsPermission below. It includes the
      // project's folder version, so folder grants are covered, at the cost of any folder change churning the ETag.
      permissionFingerprint = await secretsPermissionService.getPermissionCacheFingerprint({
        actor: grantActor,
        orgId: actorOrgId,
        projectId
      });
    }

    const etagRedisKey = KeyStorePrefixes.SecretEtag(projectId, utcDayStamp());
    // Hash of only the request inputs that change the response body, shared by the ETag field and the
    // cache key. Transport-only inputs like ifNoneMatch are excluded so a client's stale ETag can't fork
    // a fresh entry, and throwOnMissingReadValuePermission is included because it flips partial-permission
    // reads between masking values and throwing. The actor's permission identity is keyed separately.
    const requestParamsHash = generateCacheKeyFromData({
      environment,
      path,
      recursive,
      includeImports,
      expandSecretReferences: shouldExpandSecretReferences,
      expandPersonalOverrides,
      personalOverridesBehavior,
      secretImportReferencesBehavior,
      viewSecretValue,
      throwOnMissingReadValuePermission,
      ...params
    });
    const etagField = `${actorId}:${permissionFingerprint}:${requestParamsHash}`;

    const hasIfNoneMatch = ifNoneMatch !== undefined;
    let etagMissReason: SecretEtagMissReason | undefined;

    if (ifNoneMatch) {
      const storedEtag = await keyStore.hashGet(etagRedisKey, etagField);
      if (storedEtag && storedEtag === ifNoneMatch) {
        recordSecretCacheAccessMetric(SecretCacheAccessResult.NOT_MODIFIED, { hasIfNoneMatch: true });
        return { notModified: true, etag: ifNoneMatch, secrets: [], imports: [] };
      }
      etagMissReason = storedEtag ? SecretEtagMissReason.VALUE_DIFFERS : SecretEtagMissReason.FIELD_ABSENT;
    }

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret);

    recordSecretReadMetric({
      environment,
      secretPath: path
    });

    const cachedSecretDalVersion = await keyStore.pgGetIntItem(KeyStorePrefixes.SecretDalVersion(projectId));
    const secretDalVersion = Number(cachedSecretDalVersion || 0);

    const cacheKey = KeyStorePrefixes.SecretsServiceLayerCache({
      projectId,
      version: secretDalVersion,
      actorId,
      permissionFingerprint,
      permissionHash: generateCacheKeyFromData(permission.rules),
      requestParamsHash
    });

    const { decryptor: secretManagerDecryptor, encryptor: secretManagerEncryptor } =
      await kmsDataKeyService.createCipherPairWithDataKey({
        type: KmsDataKey.SecretManager,
        projectId
      });

    // Measures the serialized payload, the bytes the response is built from, so an oversized read shows up whether
    // the cache served it or not. Called right before each return, so a request that fails over from the cache to a
    // fresh read is recorded once.
    const recordReadBytes = (
      serialized: Buffer,
      referencedIds: string[],
      cacheResult: SecretCacheAccessResult,
      secretCount: number
    ) => {
      const bytes = secretReadPayloadBytes(serialized, referencedIds);
      const isLarge = bytes > getConfig().SECRET_READ_LARGE_RESPONSE_BYTES;
      recordSecretReadBytesMetric({ bytes, cacheResult, isLarge });
      if (!isLarge) return;
      logger.warn(
        `getSecrets: large secret read [projectId=${projectId}] [actorType=${actor.principal.type}] [actorId=${actorId}] [bytes=${bytes}] [secretCount=${secretCount}] [cache=${cacheResult}] [environment=${environment}] [path=${path}] [recursive=${Boolean(recursive)}] [includeImports=${Boolean(includeImports)}]`
      );
    };

    const loadSecrets = async (reportSize: (secretCount: number) => void = () => {}) => {
      const encryptedCachedSecrets = await keyStore.getItemBuffer(cacheKey);
      if (encryptedCachedSecrets) {
        try {
          await keyStore.setExpiry(cacheKey, SECRET_DAL_TTL());
          const cachedSecrets = await decompressZstd(
            secretManagerDecryptor({ cipherTextBlob: encryptedCachedSecrets })
          );
          // Decompressed bytes are the exact serialized payload the miss path hashed, so hashing them reproduces
          // the same ETag without re-serializing the object.
          const cachedEtag = `"${generateCacheKeyFromBuffer(cachedSecrets)}"`;
          const {
            secrets,
            imports = [],
            referencedSecretIds: cachedReferencedSecretIds = []
          } = JSON.parse(cachedSecrets.toString("utf8")) as {
            secrets: typeof decryptedSecrets;
            imports: typeof importedSecrets;
            referencedSecretIds?: string[];
          };
          const cachedSecretCount =
            secrets.length + imports.reduce((count, folder) => count + folder.secrets.length, 0);
          reportSize(cachedSecretCount);
          cachedReferencedSecretIds.forEach((secretId) => onSecretReferenced?.(secretId));
          // Parsed array is owned here, so rehydrate dates in place instead of cloning every secret.
          for (const secret of secrets) {
            secret.createdAt = new Date(secret.createdAt);
            secret.updatedAt = new Date(secret.updatedAt);
          }
          const payload = { secrets, imports };
          await keyStore.hashSet(etagRedisKey, etagField, cachedEtag);
          await keyStore.setExpiry(etagRedisKey, KeyStoreTtls.SecretEtagInSeconds);
          recordSecretCacheAccessMetric(SecretCacheAccessResult.HIT, { hasIfNoneMatch, etagMissReason });
          recordReadBytes(cachedSecrets, cachedReferencedSecretIds, SecretCacheAccessResult.HIT, cachedSecretCount);
          return { ...payload, etag: cachedEtag };
        } catch (err) {
          if (err instanceof ServerBusyError) throw err;
          logger.error(err, "Secret service layer cache miss");
          await keyStore.deleteItem(cacheKey);
        }
      }

      let paths: { folderId: string; path: string }[] = [];

      if (recursive) {
        const deepPaths = await recursivelyGetSecretPaths({
          folderDAL,
          projectEnvDAL,
          projectId,
          environment,
          currentPath: path
        });

        if (!deepPaths?.length) {
          throw new NotFoundError({
            message: `Folder with path '${path}' in environment '${environment}' was not found. Please ensure the environment slug and secret path is correct.`,
            name: "SecretPathNotFound"
          });
        }

        paths = deepPaths.map(({ folderId, path: p }) => ({ folderId, path: p }));
      } else {
        const folder = await folderDAL.findBySecretPath(projectId, environment, path);
        if (!folder) {
          throw new NotFoundError({
            message: `Folder with path '${path}' in environment '${environment}' was not found. Please ensure the environment slug and secret path is correct.`,
            name: "SecretPathNotFound"
          });
        }

        paths = [{ folderId: folder.id, path }];
      }

      const groupedPaths = groupBy(paths, (p) => p.folderId);

      const unfilteredSecrets = await secretDAL.findByFolderIds({
        folderIds: paths.map((p) => p.folderId),
        userId: actorId,
        tx: undefined,
        filters: params
      });
      reportSize(unfilteredSecrets.length);

      throwIfClientDisconnected(abortSignal);

      let secrets: typeof unfilteredSecrets = [];

      if (personalOverridesBehavior === PersonalOverridesBehavior.IncludeAll) {
        secrets = unfilteredSecrets;
      } else if (personalOverridesBehavior === PersonalOverridesBehavior.NeverInclude) {
        secrets = unfilteredSecrets.filter((el) => el.type === SecretType.Shared);
      } else if (personalOverridesBehavior === PersonalOverridesBehavior.Priority) {
        // if include personaloverrides is enabled, personal overrides should take PRIORITY over shared secrets.
        // this means if the secrets array already contains a shared secret of the same secret, and the current element is a personal secret, we should replace the existing shared secret with the personal secret.
        // the TLDR is that we should always ensure that there is only ever 1 secret with the same key (in the same folder). and if personal secrets are included, they should take priorty.
        const secretMap = new Map<string, (typeof unfilteredSecrets)[number]>();

        unfilteredSecrets.forEach((el) => {
          const key = `${el.key}-${el.folderId}`;
          const existing = secretMap.get(key);

          if (!existing) {
            // no duplicate, add it (might be shared, might be personal)
            secretMap.set(key, el);
          } else if (el.type === SecretType.Personal) {
            // duplicate found and current is personal, replace (personal takes priority)
            secretMap.set(key, el);
          }
          // if duplicate found but current is shared, keep existing (which might be personal)
        });

        secrets = Array.from(secretMap.values());
      }

      // scott: if any of this changes it also needs to be mirrored in secret rotation for getting dashboard secrets
      const decryptedSecrets: ReturnType<typeof reshapeBridgeSecret>[] = [];
      for (const secret of secrets) {
        const secretPath = groupedPaths[secret.folderId][0].path;
        const secretSubjectFields = {
          environment,
          secretPath,
          secretName: secret.key,
          secretTags: secret.tags.map((i) => i.slug)
        };

        const canDescribeSecret = SecretReadAccess.can(
          permission,
          ProjectPermissionSecretActions.DescribeSecret,
          secretSubjectFields
        );
        if (!canDescribeSecret) continue;

        const canReadValue =
          viewSecretValue &&
          SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, secretSubjectFields);

        if (viewSecretValue && !canReadValue) {
          // Recursive secret, should be filtered out
          if (secretPath !== path) continue;

          if (throwOnMissingReadValuePermission) {
            SecretReadAccess.assert(permission, ProjectPermissionSecretActions.ReadValue, secretSubjectFields);
          }
          // Otherwise keep the secret with its value masked below.
        }

        const isPersonalSecret = secret.userId === actorId && secret.type === SecretType.Personal;
        const isValueMasked = !canReadValue && !isPersonalSecret;

        decryptedSecrets.push(
          reshapeBridgeSecret(
            projectId,
            environment,
            secretPath,
            {
              ...secret,
              secretMetadata: secret.secretMetadata?.map((el) => ({
                isEncrypted: Boolean(el.encryptedValue),
                key: el.key,
                value: el.encryptedValue
                  ? secretManagerDecryptor({ cipherTextBlob: el.encryptedValue }).toString()
                  : el.value || ""
              })),
              value:
                !isValueMasked && secret.encryptedValue
                  ? secretManagerDecryptor({ cipherTextBlob: secret.encryptedValue }).toString()
                  : "",
              comment: secret.encryptedComment
                ? secretManagerDecryptor({ cipherTextBlob: secret.encryptedComment }).toString()
                : ""
            },
            isValueMasked
          )
        );
      }

      // note(daniel):  when in relative mode, direct secret references also resolve through imported secrets.
      // wrap secretDAL with import-aware fetch so the expander sees the full merged view.
      // A read that expands references with the reader's personal overrides keeps the ids its references resolved to,
      // since matching a reference by key would credit the shared secret an override replaced. They are cached with
      // the result, as a cache hit expands nothing. Every other read caches exactly what it did before.
      const referencedSecretIds = new Set<string>();
      const collectReferencedSecrets = expandPersonalOverrides
        ? (_secret: unknown, secretIds: string[]) => secretIds.forEach((secretId) => referencedSecretIds.add(secretId))
        : undefined;
      const withReferencedSecretIds = <T extends object>(payload: T) =>
        referencedSecretIds.size ? { ...payload, referencedSecretIds: [...referencedSecretIds].sort() } : payload;
      const reportReferencedSecrets = () => referencedSecretIds.forEach((secretId) => onSecretReferenced?.(secretId));
      // Logged at write time only, so each entry is logged once however often it is hit. The etag lets
      // us count how many actors cache an identical payload.
      const logLargeSecretCacheEntry = (entry: {
        cacheBytes: number;
        uncompressedBytes: number;
        stored: boolean;
        etag: string;
        importedSecretCount: number;
      }) => {
        if (entry.cacheBytes < LARGE_SECRET_CACHE_LOG_BYTES) return;
        logger.info(
          `getSecrets: large secret cache entry [projectId=${projectId}] [actorType=${actor.principal.type}] [actorId=${actorId}] [cacheBytes=${entry.cacheBytes}] [uncompressedBytes=${entry.uncompressedBytes}] [stored=${entry.stored}] [secretCount=${decryptedSecrets.length}] [importedSecretCount=${entry.importedSecretCount}] [environment=${environment}] [path=${path}] [recursive=${Boolean(recursive)}] [includeImports=${Boolean(includeImports)}] [expandSecretReferences=${Boolean(shouldExpandSecretReferences)}] [cacheVersion=${secretDalVersion}] [etag=${entry.etag}]`
        );
      };

      const mainExpanderSecretDAL =
        secretImportReferencesBehavior === SecretImportReferencesBehavior.Relative
          ? {
              findByFolderId: createFetchFolderSecretsWithImports({ projectId, secretDAL, secretImportDAL, folderDAL })
            }
          : secretDAL;

      const { expandSecretReferences } = expandSecretReferencesFactory({
        projectId,
        folderDAL,
        secretDAL: mainExpanderSecretDAL,
        decryptSecretValue: (value) =>
          value ? secretManagerDecryptor({ cipherTextBlob: value }).toString() : undefined,
        canExpandValue: (expandEnvironment, expandSecretPath, expandSecretKey, expandSecretTags) =>
          SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
            environment: expandEnvironment,
            secretPath: expandSecretPath,
            secretName: expandSecretKey,
            secretTags: expandSecretTags
          }),
        userId:
          (personalOverridesBehavior === PersonalOverridesBehavior.Priority ||
            personalOverridesBehavior === PersonalOverridesBehavior.IncludeAll) &&
          expandPersonalOverrides
            ? actorId
            : undefined,
        actorOrgId,
        orgDAL,
        projectFolderGrantDAL,
        projectDAL,
        kmsDataKeyService,
        // mainExpanderSecretDAL may be import-aware in relative mode. Keep cross-project
        // reads on the raw DAL so source imports are not resolved through this target project.
        crossProjectSecretDAL: secretDAL,
        onSecretExpanded: collectReferencedSecrets,
        abortSignal
      });

      if (shouldExpandSecretReferences) {
        throwIfClientDisconnected(abortSignal);
        const errors = await expandSecretReferencesGroupedByPath({
          // expandSecretReferences returns values without "${" unchanged, so skip them rather than await each one
          secrets: decryptedSecrets.filter((secret) => secret.secretValue.includes("${")),
          environment,
          expandSecretReferences
        });
        if (errors.length > 0) {
          throw new ForbiddenRequestError({
            message: "Failed to expand one or more secret references",
            details: errors.map((err) => err.error)
          });
        }
      }

      if (!includeImports) {
        const payload = { secrets: decryptedSecrets, imports: [] };
        const serializedPayload = Buffer.from(JSON.stringify(withReferencedSecretIds(payload)));
        const computedEtag = `"${generateCacheKeyFromBuffer(serializedPayload)}"`;
        const encryptedUpdatedCachedSecrets = secretManagerEncryptor({
          plainText: await compressZstd(serializedPayload)
        }).cipherTextBlob;
        const cacheBytes = encryptedUpdatedCachedSecrets.byteLength;
        const stored = cacheBytes < MAX_SECRET_CACHE_BYTES;
        if (stored) {
          await keyStore.setItemWithExpiry(cacheKey, SECRET_DAL_TTL(), encryptedUpdatedCachedSecrets);
        }
        recordSecretCacheWriteMetric({ bytes: cacheBytes, stored });
        logLargeSecretCacheEntry({
          cacheBytes,
          uncompressedBytes: serializedPayload.byteLength,
          stored,
          etag: computedEtag,
          importedSecretCount: 0
        });
        recordSecretCacheAccessMetric(SecretCacheAccessResult.MISS, { hasIfNoneMatch, etagMissReason });
        await keyStore.hashSet(etagRedisKey, etagField, computedEtag);
        await keyStore.setExpiry(etagRedisKey, KeyStoreTtls.SecretEtagInSeconds);
        reportReferencedSecrets();
        recordReadBytes(
          serializedPayload,
          [...referencedSecretIds],
          SecretCacheAccessResult.MISS,
          decryptedSecrets.length
        );
        return { ...payload, etag: computedEtag };
      }

      throwIfClientDisconnected(abortSignal);

      const secretImports = await secretImportDAL.findByFolderIds(paths.map((p) => p.folderId));
      const allowedImports = secretImports.filter(({ isReplication }) => !isReplication);

      const { expandImportedSecretReferences } = createRelativeImportExpander({
        projectId,
        currentEnvironment: environment,
        currentSecretPath: path,
        secretDAL,
        secretImportDAL,
        folderDAL,
        decryptSecretValue: (value) => (value ? secretManagerDecryptor({ cipherTextBlob: value }).toString() : ""),
        canExpandValue: (expandEnvironment, expandSecretPath, expandSecretKey, expandSecretTags) =>
          SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
            environment: expandEnvironment,
            secretPath: expandSecretPath,
            secretName: expandSecretKey,
            secretTags: expandSecretTags
          }),
        userId: expandPersonalOverrides ? actor.principal.id : undefined,
        onSecretExpanded: collectReferencedSecrets,
        abortSignal
      });

      const importedSecrets = await fnSecretsV2FromImports({
        viewSecretValue,
        secretImports: allowedImports,
        secretDAL,
        folderDAL,
        secretImportDAL,
        secretImportVersionService,
        folderIds: paths.map((folderPath) => folderPath.folderId),
        userId: expandPersonalOverrides ? actor.principal.id : undefined,
        personalOverridesBehavior,
        expandSecretReferences:
          secretImportReferencesBehavior === SecretImportReferencesBehavior.Relative
            ? expandImportedSecretReferences
            : expandSecretReferences,
        decryptor: (value) => (value ? secretManagerDecryptor({ cipherTextBlob: value }).toString() : ""),
        importAccessScopeByFolderId: new Map(
          paths.map((folderPath) => [
            folderPath.folderId,
            {
              environment,
              secretPath: folderPath.path
            }
          ])
        ),
        hasSecretAccess: (expandEnvironment, expandSecretPath, expandSecretKey, expandSecretTags) => {
          const canDescribe = SecretReadAccess.can(permission, ProjectPermissionSecretActions.DescribeSecret, {
            environment: expandEnvironment,
            secretPath: expandSecretPath,
            secretName: expandSecretKey,
            secretTags: expandSecretTags
          });

          const canReadValue = SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
            environment: expandEnvironment,
            secretPath: expandSecretPath,
            secretName: expandSecretKey,
            secretTags: expandSecretTags
          });

          return viewSecretValue ? canDescribe && canReadValue : canDescribe;
        },
        projectId,
        projectFolderGrantDAL,
        actorOrgId,
        orgDAL,
        kmsDataKeyService,
        abortSignal,
        onSecretsLoaded: (importedSecretCount) => reportSize(decryptedSecrets.length + importedSecretCount)
      });
      reportSize(decryptedSecrets.length + importedSecrets.reduce((count, folder) => count + folder.secrets.length, 0));

      const payload = { secrets: decryptedSecrets, imports: importedSecrets };
      const serializedPayload = Buffer.from(JSON.stringify(withReferencedSecretIds(payload)));
      const computedEtag = `"${generateCacheKeyFromBuffer(serializedPayload)}"`;
      const encryptedUpdatedCachedSecrets = secretManagerEncryptor({
        plainText: await compressZstd(serializedPayload)
      }).cipherTextBlob;
      const cacheBytes = encryptedUpdatedCachedSecrets.byteLength;
      const stored = cacheBytes < MAX_SECRET_CACHE_BYTES;
      if (stored) {
        await keyStore.setItemWithExpiry(cacheKey, SECRET_DAL_TTL(), encryptedUpdatedCachedSecrets);
      }
      recordSecretCacheWriteMetric({ bytes: cacheBytes, stored });
      const importedSecretCount = importedSecrets.reduce((count, folder) => count + folder.secrets.length, 0);
      logLargeSecretCacheEntry({
        cacheBytes,
        uncompressedBytes: serializedPayload.byteLength,
        stored,
        etag: computedEtag,
        importedSecretCount
      });
      recordSecretCacheAccessMetric(SecretCacheAccessResult.MISS, { hasIfNoneMatch, etagMissReason });
      await keyStore.hashSet(etagRedisKey, etagField, computedEtag);
      await keyStore.setExpiry(etagRedisKey, KeyStoreTtls.SecretEtagInSeconds);
      reportReferencedSecrets();
      recordReadBytes(
        serializedPayload,
        [...referencedSecretIds],
        SecretCacheAccessResult.MISS,
        decryptedSecrets.length + importedSecretCount
      );
      return { ...payload, etag: computedEtag };
    };

    return secretReadSlot
      ? secretReadSlot(loadSecrets, { sizeKey: `${projectId}:${requestParamsHash}` })
      : loadSecrets();
  };

  const getSecretById = async ({ actor, secretId, viewSecretValue }: TGetASecretByIdDTO) => {
    const secret = await secretDAL.findOneWithTags({
      [`${TableName.SecretV2}.id` as "id"]: secretId
    });

    if (!secret) {
      throw new NotFoundError({
        message: `Secret with ID '${secretId}' not found`,
        name: "GetSecretById"
      });
    }

    const [folderWithPath] = await folderDAL.findSecretPathByFolderIds(secret.projectId, [secret.folderId]);

    if (!folderWithPath) {
      throw new NotFoundError({
        message: `Folder with id '${secret.folderId}' not found`,
        name: "GetSecretById"
      });
    }

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: secret.projectId });

    SecretReadAccess.assert(
      permission,
      viewSecretValue ? ProjectPermissionSecretActions.ReadValue : ProjectPermissionSecretActions.DescribeSecret,
      {
        environment: folderWithPath.environmentSlug,
        secretPath: folderWithPath.path,
        secretName: secret.key,
        secretTags: secret.tags.map((i) => i.slug)
      }
    );

    if (secret.type === SecretType.Personal && secret.userId !== actor.principal.id) {
      throw new ForbiddenRequestError({
        message: "You are not allowed to access this secret",
        name: "GetSecretById"
      });
    }

    const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: secret.projectId
    });

    let secretValue = INFISICAL_SECRET_VALUE_HIDDEN_MASK;
    if (viewSecretValue) {
      secretValue = secret.encryptedValue
        ? secretManagerDecryptor({ cipherTextBlob: secret.encryptedValue }).toString()
        : "";
    }

    const secretComment = secret.encryptedComment
      ? secretManagerDecryptor({ cipherTextBlob: secret.encryptedComment }).toString()
      : "";

    return reshapeBridgeSecret(
      secret.projectId,
      folderWithPath.environmentSlug,
      folderWithPath.path,
      {
        ...secret,
        secretMetadata: secret.secretMetadata?.map((el) => ({
          isEncrypted: Boolean(el.encryptedValue),
          key: el.key,
          value: el.encryptedValue
            ? secretManagerDecryptor({ cipherTextBlob: el.encryptedValue }).toString()
            : el.value || ""
        })),
        value: secretValue,
        comment: secretComment
      },
      !viewSecretValue
    );
  };

  const getSecretByName = async ({
    actor,
    projectId,
    environment,
    path,
    type,
    secretName,
    version,
    viewSecretValue,
    includeImports,
    expandSecretReferences: shouldExpandSecretReferences,
    expandPersonalOverrides,
    onSecretReferenced,
    secretReadSlot
  }: TGetASecretDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const folder = await folderDAL.findBySecretPath(projectId, environment, path);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${path}' in environment with slug '${environment}' not found`,
        name: "GetSecretByName"
      });
    const folderId = folder.id;

    let secretType = type;
    if (actor.principal.type === ActorType.SERVICE) {
      logger.info(
        `secretServiceFactory: overriding secret type for service token [projectId=${projectId}] [factoryFunctionName=getSecretByName]`
      );
      secretType = SecretType.Shared;
    }

    const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });

    const secret = await (version === undefined
      ? secretDAL.findOneWithTags({
          folderId,
          type: secretType,
          [`${TableName.SecretV2}.key` as "key"]: secretName,
          [`${TableName.SecretV2}.userId` as "userId"]: secretType === SecretType.Personal ? actor.principal.id : null
        })
      : secretVersionDAL
          .findOneWithTags({
            folderId,
            version,
            type: secretType,
            userId: secretType === SecretType.Personal ? actor.principal.id : null,
            key: secretName
          })
          .then((el) =>
            el
              ? {
                  ...SecretsV2Schema.extend({
                    tags: z
                      .object({
                        slug: z.string(),
                        name: z.string(),
                        id: z.string(),
                        color: z.string().nullable().optional()
                      })
                      .array()
                      .default([])
                      .optional()
                  }).parse({
                    ...el,
                    id: el.secretId
                  }),
                  secretMetadata: undefined
                }
              : undefined
          ));

    // a version keeps the name and tags it was written with, so reading one must also pass the secret as it is now
    const currentSecret = version !== undefined && secret ? await secretDAL.findOne({ id: secret.id }) : undefined;
    const secretsToCheck = currentSecret ? [secret, currentSecret] : [secret];

    secretsToCheck.forEach((el) =>
      SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
        environment,
        secretPath: path,
        secretName: el?.key ?? secretName,
        secretTags: (el?.tags || []).map((tag) => tag.slug)
      })
    );

    recordSecretReadMetric({
      environment,
      secretPath: path,
      name: secretName
    });

    // this will throw if the user doesn't have read value permission no matter what
    // because if its an expansion, it will fully depend on the value.
    const referencedSecretIdsByLocation = new Map<string, string[]>();
    const { expandSecretReferences } = expandSecretReferencesFactory({
      projectId,
      folderDAL,
      secretDAL,
      decryptSecretValue: (value) => (value ? secretManagerDecryptor({ cipherTextBlob: value }).toString() : undefined),
      canExpandValue: (expandEnvironment, expandSecretPath, expandSecretKey, expandSecretTags) => {
        return SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
          environment: expandEnvironment,
          secretPath: expandSecretPath,
          secretName: expandSecretKey,
          secretTags: expandSecretTags
        });
      },
      userId: secretType === SecretType.Personal && expandPersonalOverrides ? actor.principal.id : undefined,
      actorOrgId: actor.org.id,
      orgDAL,
      projectFolderGrantDAL,
      projectDAL,
      kmsDataKeyService,
      onSecretExpanded: onSecretReferenced
        ? ({ environment: expandedEnvironment, secretPath: expandedPath, secretKey }, secretIds) =>
            referencedSecretIdsByLocation.set(`${expandedEnvironment}:${expandedPath}:${secretKey}`, secretIds)
        : undefined
    });
    // The imports expand every imported secret, so only the references of the secret returned are passed on.
    const reportReferencesOf = (secretEnvironment: string, secretPath: string, secretKey: string) =>
      referencedSecretIdsByLocation
        .get(`${secretEnvironment}:${secretPath}:${secretKey}`)
        ?.forEach((secretId) => onSecretReferenced?.(secretId));

    // now if secret is not found
    // then search for imported secrets
    // here we consider the import order also thus starting from bottom

    // currently filters out the secrets that the user doesn't have access to read value on
    if (!secret && includeImports) {
      const loadImportedSecrets = async (reportSize: (secretCount: number) => void = () => {}) => {
        const secretImports = await secretImportDAL.find({ folderId, isReplication: false });
        const loadedImports = await fnSecretsV2FromImports({
          secretImports,
          viewSecretValue,
          secretDAL,
          folderDAL,
          secretImportDAL,
          secretImportVersionService,
          folderIds: [folderId],
          userId: secretType === SecretType.Personal ? actor.principal.id : undefined,
          personalOverridesBehavior:
            secretType === SecretType.Personal ? PersonalOverridesBehavior.Priority : undefined,
          decryptor: (value) => (value ? secretManagerDecryptor({ cipherTextBlob: value }).toString() : ""),
          expandSecretReferences: shouldExpandSecretReferences && viewSecretValue ? expandSecretReferences : undefined,
          importAccessScopeByFolderId: new Map([[folderId, { environment, secretPath: path }]]),
          hasSecretAccess: (expandEnvironment, expandSecretPath, expandSecretKey, expandSecretTags) => {
            return SecretReadAccess.can(permission, ProjectPermissionSecretActions.DescribeSecret, {
              environment: expandEnvironment,
              secretPath: expandSecretPath,
              secretName: expandSecretKey,
              secretTags: expandSecretTags
            });
          },
          hasPinnedSecretValueAccess: (expandEnvironment, expandSecretPath, expandSecretKey, expandSecretTags) =>
            SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
              environment: expandEnvironment,
              secretPath: expandSecretPath,
              secretName: expandSecretKey,
              secretTags: expandSecretTags
            }),
          projectId,
          projectFolderGrantDAL,
          actorOrgId: actor.org.id,
          orgDAL,
          kmsDataKeyService,
          onSecretsLoaded: reportSize
        });
        reportSize(countImportedSecrets(loadedImports));
        return loadedImports;
      };
      const importedSecrets = await (secretReadSlot
        ? secretReadSlot(loadImportedSecrets, {
            sizeKey: getImportedSecretsSizeKey("secret-by-name", { projectId, environment, secretPath: path })
          })
        : loadImportedSecrets());

      for (let i = importedSecrets.length - 1; i >= 0; i -= 1) {
        for (let j = 0; j < importedSecrets[i].secrets.length; j += 1) {
          const importedSecret = importedSecrets[i].secrets[j];
          if (secretName === importedSecret.key) {
            if (secretType === SecretType.Personal && importedSecret.type !== SecretType.Personal) {
              throw new NotFoundError({
                message: `Secret with name '${secretName}' not found`
              });
            }

            let secretValueHidden = true;

            if (viewSecretValue) {
              if (
                (importedSecret.secretValueHidden ||
                  !SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
                    environment: importedSecrets[i].accessScope.environment,
                    secretPath: importedSecrets[i].accessScope.secretPath,
                    secretName: importedSecret.key,
                    secretTags: (importedSecret.secretTags || []).map((el) => el.slug)
                  })) &&
                secretType !== SecretType.Personal
              ) {
                throw new ForbiddenRequestError({
                  message: `You do not have permission to view secret import value on secret with name '${secretName}'`,
                  name: "ForbiddenReadSecretError"
                });
              }

              secretValueHidden = false;
            }

            reportReferencesOf(importedSecrets[i].environment, importedSecrets[i].secretPath, secretName);
            return reshapeBridgeSecret(
              projectId,
              importedSecrets[i].environment,
              importedSecrets[i].secretPath,
              {
                ...importedSecret,
                value: importedSecret.secretValue || "",
                comment: importedSecret.secretComment || ""
              },
              secretValueHidden
            );
          }
        }
      }
    }
    if (!secret) throw new NotFoundError({ message: `Secret with name '${secretName}' not found` });

    let secretValue = secret.encryptedValue
      ? secretManagerDecryptor({ cipherTextBlob: secret.encryptedValue }).toString()
      : "";
    if (shouldExpandSecretReferences && secretValue && viewSecretValue) {
      // eslint-disable-next-line
      const expandedSecretValue = await expandSecretReferences({
        environment,
        secretPath: path,
        value: secretValue,
        skipMultilineEncoding: secret.skipMultilineEncoding,
        secretKey: secret.key
      });

      secretValue = expandedSecretValue || "";
    }

    let secretValueHidden = true;

    if (viewSecretValue) {
      if (
        !secretsToCheck.every((el) =>
          SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
            environment,
            secretPath: path,
            secretName: el?.key ?? secretName,
            secretTags: (el?.tags || []).map((tag) => tag.slug)
          })
        ) &&
        secretType !== SecretType.Personal
      ) {
        throw new ForbiddenRequestError({
          message: `You do not have permission to view secret value on secret with name '${secretName}'`,
          name: "ForbiddenReadSecretError"
        });
      }

      secretValueHidden = false;
    }

    reportReferencesOf(environment, path, secret.key);
    return reshapeBridgeSecret(
      projectId,
      environment,
      path,
      {
        ...secret,
        secretMetadata: secret.secretMetadata?.map((el) => ({
          isEncrypted: Boolean(el.encryptedValue),
          key: el.key,
          value: el.encryptedValue
            ? secretManagerDecryptor({ cipherTextBlob: el.encryptedValue }).toString()
            : el.value || ""
        })),
        value: secretValue,
        comment: secret.encryptedComment
          ? secretManagerDecryptor({ cipherTextBlob: secret.encryptedComment }).toString()
          : ""
      },
      secretValueHidden
    );
  };

  const dispatchSecretCreateSideEffects = async ({
    projectId,
    orgId,
    actor,
    actorId,
    environmentSlug,
    environmentName,
    secretPath,
    secretKeys
  }: TDispatchSecretCreateSideEffectsDTO) => {
    await secretQueueService.syncSecrets({
      actor,
      actorId,
      secretPath,
      projectId,
      orgId,
      environmentSlug,
      environmentName,
      events: [
        {
          type: ProjectEvents.SecretCreate,
          secretKeys,
          secretPath,
          environment: environmentSlug,
          projectId
        }
      ]
    });
  };

  const createManySecret = async ({
    secretPath,
    actor,
    environment,
    projectId,
    folder: providedFolder,
    secrets: inputSecrets,
    tx: providedTx,
    commitChanges,
    skipPostProcessing = false,
    deferFolderSizeCheck,
    deferredPinnedImportSyncs
  }: TCreateManySecretDTO & {
    tx?: Knex;
    commitChanges?: TCommitResourceChangeDTO[];
    skipPostProcessing?: boolean;
    deferredPinnedImportSyncs?: string[];
    // See TFnSecretBulkInsert.deferFolderSizeCheck.
    deferFolderSizeCheck?: boolean;
  }) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    if (
      permission.hasProjectEnforcement({ name: "enforceEncryptedSecretManagerSecretMetadata" }) &&
      inputSecrets.some((secret) => secret.secretMetadata?.some((meta) => !meta.isEncrypted))
    ) {
      throw new BadRequestError({
        message: "Encrypted secret metadata is enforced for this project. Cannot create unencrypted secret metadata."
      });
    }

    // deduplicate secrets by key, keeping the last occurrence
    const seen = new Map<string, (typeof inputSecrets)[number]>();
    for (const secret of inputSecrets) {
      seen.set(secret.secretKey, secret);
    }
    const deduplicatedSecrets = Array.from(seen.values());

    // the lookup has to go through a caller-supplied transaction: the folder may have been created in it
    // and not yet committed, and reading outside it would check out a second connection while it is open.
    const folder = providedFolder ?? (await folderDAL.findBySecretPath(projectId, environment, secretPath, providedTx));
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`,
        name: "CreateManySecret"
      });
    const folderId = folder.id;

    const secrets = await secretDAL.find(
      {
        folderId,
        type: SecretType.Shared,
        $in: {
          [`${TableName.SecretV2}.key` as "key"]: deduplicatedSecrets.map((el) => el.secretKey)
        }
      },
      { tx: providedTx }
    );
    if (secrets.length)
      throw new BadRequestError({
        message: `Secret already exists: ${secrets.map((el) => `'${el.key}'`).join(", ")} in path '${secretPath}' of environment '${environment}'`
      });

    // requestMemoize can hand back a value read outside a caller-supplied transaction, so it is bypassed here
    const project = providedTx
      ? await projectDAL.findById(projectId, providedTx)
      : await requestMemoize(requestMemoKeys.projectFindById(projectId), () => projectDAL.findById(projectId));

    if (!providedTx) {
      await scanSecretPolicyViolations(
        projectId,
        secretPath,
        deduplicatedSecrets,
        project.secretDetectionIgnoreValues || []
      );
    }

    await $validateSecrets(
      {
        projectId,
        environment,
        envId: folder.envId,
        secretPath,
        secrets: deduplicatedSecrets.map((el) => ({ key: el.secretKey, value: el.secretValue }))
      },
      permission,
      providedTx
    );

    // get all tags
    const sanitizedTagIds = [...new Set(deduplicatedSecrets.flatMap(({ tagIds = [] }) => tagIds))];
    const tags = sanitizedTagIds.length
      ? await secretTagDAL.findManyTagsById(projectId, sanitizedTagIds, providedTx)
      : [];
    if (tags.length !== sanitizedTagIds.length)
      throw new NotFoundError({ message: `Tag not found. Found ${tags.map((el) => el.slug).join(",")}` });
    const tagsGroupByID = groupBy(tags, (i) => i.id);

    deduplicatedSecrets.forEach((el) => {
      permission.assert({
        action: ProjectPermissionSecretActions.Create,
        subject: ProjectPermissionSub.Secrets,
        fields: {
          environment,
          secretPath,
          secretName: el.secretKey,
          secretTags: (el.tagIds || []).map((i) => tagsGroupByID[i][0].slug)
        }
      });
    });

    // now get all secret references made and validate the permission
    const secretReferencesGroupByInputSecretKey: Record<string, ReturnType<typeof getAllSecretReferences>> = {};
    const secretReferences: TSecretReference[] = [];
    deduplicatedSecrets.forEach((el) => {
      if (el.secretValue) {
        const references = getAllSecretReferences(el.secretValue);
        secretReferencesGroupByInputSecretKey[el.secretKey] = references;
        secretReferences.push(...references.nestedReferences);
        references.localReferences.forEach((localRefKey) => {
          secretReferences.push({ secretKey: localRefKey, secretPath, environment });
        });
      }
    });
    await $validateSecretReferences(projectId, permission, secretReferences, providedTx);

    const ciphers = await prepareSecretWriteCiphers({
      kmsDataKeyService,
      projectId,
      orgId: actor.org.id,
      tx: providedTx
    });
    const { encryptor: secretManagerEncryptor, decryptor: secretManagerDecryptor } = ciphers.secretManager;
    const { blindIndexer } = ciphers;

    let pinnedImportIds: string[] = [];
    const executeBulkInsert = async (tx: Knex) => {
      const inputSecretsWithBlindIndex = await Promise.all(
        deduplicatedSecrets.map(async (el) => {
          const references = secretReferencesGroupByInputSecretKey[el.secretKey]?.nestedReferences;
          const blindIndexes = await (el.secretValue
            ? blindIndexer.generateBlindIndexes(Buffer.from(el.secretValue))
            : null);

          return {
            version: 1,
            encryptedComment: setKnexStringValue(
              el.secretComment,
              (value) => secretManagerEncryptor({ plainText: Buffer.from(value) }).cipherTextBlob
            ),
            encryptedValue: el.secretValue
              ? secretManagerEncryptor({ plainText: Buffer.from(el.secretValue) }).cipherTextBlob
              : undefined,
            skipMultilineEncoding: el.skipMultilineEncoding,
            key: el.secretKey,
            tagIds: el.tagIds,
            references,
            secretMetadata: el.secretMetadata?.map((meta) => ({
              key: meta.key,
              [meta.isEncrypted ? "encryptedValue" : "value"]: meta.isEncrypted
                ? secretManagerEncryptor({ plainText: Buffer.from(meta.value) }).cipherTextBlob
                : meta.value
            })),
            type: SecretType.Shared,
            blindIndexes
          };
        })
      );

      const modifiedSecretsInDB = await fnSecretBulkInsert({
        inputSecrets: inputSecretsWithBlindIndex,
        folderId,
        eventEmitter,
        eventScope: { projectId, environment, secretPath: `/${secretPath.split("/").filter(Boolean).join("/")}` },
        commitChanges,
        orgId: actor.org.id,
        secretDAL,
        resourceMetadataDAL,
        folderCommitService,
        secretVersionDAL,
        secretTagDAL,
        secretVersionTagDAL,
        actor: {
          type: actor.principal.type,
          actorId: actor.principal.id
        },
        tx,
        deferFolderSizeCheck
      });
      if (!providedTx || deferredPinnedImportSyncs) {
        pinnedImportIds = await secretImportVersionService.pinCreatedSecrets(
          {
            sourceFolder: {
              id: folderId,
              envId: folder.envId,
              path: canonicalizeSecretPath(secretPath)
            },
            secretIds: modifiedSecretsInDB.filter((el) => el.type === SecretType.Shared).map((el) => el.id),
            projectId,
            actor: actor.principal.type
          },
          tx
        );
      }
      await secretDAL.invalidateSecretCacheByProjectId(projectId, tx);
      return modifiedSecretsInDB;
    };

    const newSecrets = providedTx
      ? await executeBulkInsert(providedTx)
      : await secretDAL.transaction(executeBulkInsert);

    if (deferredPinnedImportSyncs) {
      deferredPinnedImportSyncs.push(...pinnedImportIds);
    } else {
      await secretImportVersionService.syncPinnedImportDestinations({
        projectId,
        orgId: actor.org.id,
        actor: actor.principal.type,
        actorId: actor.principal.id,
        secretImportIds: pinnedImportIds
      });
    }

    if (!skipPostProcessing) {
      await dispatchSecretCreateSideEffects({
        actor: actor.principal.type,
        actorId: actor.principal.id,
        secretPath,
        projectId,
        orgId: actor.org.id,
        environmentSlug: folder.environment.slug,
        environmentName: folder.environment.name,
        secretKeys: newSecrets.map((el) => el.key)
      });
    }

    return newSecrets.map((el) => {
      const secretValueHidden = !SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
        environment,
        secretPath,
        secretName: el.key,
        secretTags: el.tags?.map((i) => i.slug)
      });

      return reshapeBridgeSecret(
        projectId,
        environment,
        secretPath,
        {
          ...el,
          secretMetadata: undefined,
          value: el.encryptedValue ? secretManagerDecryptor({ cipherTextBlob: el.encryptedValue }).toString() : "",
          comment: el.encryptedComment ? secretManagerDecryptor({ cipherTextBlob: el.encryptedComment }).toString() : ""
        },
        secretValueHidden,
        actor.principal.id
      );
    });
  };

  const updateManySecret = async ({
    actor,
    environment,
    projectId,
    secretPath: defaultSecretPath = "/",
    secrets: inputSecrets,
    mode: updateMode,
    tx: providedTx,
    commitChanges,
    skipPostProcessing = false,
    deferredReferenceSyncs,
    deferFolderSizeCheck,
    deferredPinnedImportSyncs
  }: TUpdateManySecretDTO & {
    tx?: Knex;
    commitChanges?: TCommitResourceChangeDTO[];
    skipPostProcessing?: boolean;
    deferredPinnedImportSyncs?: string[];
    deferredReferenceSyncs?: Parameters<TSecretQueueFactory["syncSecrets"]>[0][];
    // See TFnSecretBulkInsert.deferFolderSizeCheck.
    deferFolderSizeCheck?: boolean;
  }) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    if (
      permission.hasProjectEnforcement({ name: "enforceEncryptedSecretManagerSecretMetadata" }) &&
      inputSecrets.some((secret) => secret.secretMetadata?.some((meta) => !meta.isEncrypted))
    ) {
      throw new BadRequestError({
        message: "Encrypted secret metadata is enforced for this project. Cannot create unencrypted secret metadata."
      });
    }

    const secretsToUpdateGroupByPath = groupBy(inputSecrets, (el) => el.secretPath || defaultSecretPath);

    // deduplicate secrets by key within each path, keeping the last occurrence
    for (const path of Object.keys(secretsToUpdateGroupByPath)) {
      const seen = new Map<string, (typeof secretsToUpdateGroupByPath)[string][number]>();
      for (const secret of secretsToUpdateGroupByPath[path]) {
        seen.set(secret.secretKey, secret);
      }
      secretsToUpdateGroupByPath[path] = Array.from(seen.values());
    }

    const projectEnvironment = await projectEnvDAL.findOne({ projectId, slug: environment }, providedTx);
    if (!projectEnvironment) {
      throw new NotFoundError({
        message: `Environment with slug '${environment}' in project with ID '${projectId}' not found`
      });
    }

    const folders = await folderDAL.findByManySecretPath(
      Object.keys(secretsToUpdateGroupByPath).map((el) => ({ envId: projectEnvironment.id, secretPath: el })),
      providedTx
    );
    const secretPaths = Object.keys(secretsToUpdateGroupByPath);

    const ciphers = await prepareSecretWriteCiphers({
      kmsDataKeyService,
      projectId,
      orgId: actor.org.id,
      tx: providedTx
    });
    const { encryptor: secretManagerEncryptor, decryptor: secretManagerDecryptor } = ciphers.secretManager;
    const { blindIndexer } = ciphers;

    // Function to execute the bulk update operation
    // Reference rewrites queue their syncs here and they go out once the writes commit, so a rename refused later in
    // the same transaction never notifies anyone. A caller holding the transaction (or its own list) sends them.
    const ownReferenceSyncs: Parameters<TSecretQueueFactory["syncSecrets"]>[0][] | undefined =
      !deferredReferenceSyncs && !providedTx ? [] : undefined;
    const referenceSyncs = deferredReferenceSyncs ?? ownReferenceSyncs;
    let pinnedImportIds: string[] = [];
    const executeBulkUpdate = async (tx: Knex) => {
      const changedPinnedImportIds: string[] = [];
      const updatedSecrets: Array<
        TSecretsV2 & {
          secretPath: string;
          secretMetadata?: ResourceMetadataWithEncryptionDTO;
          tags: {
            id: string;
            slug: string;
            color?: string | null;
            name: string;
          }[];
        }
      > = [];

      for await (const [folderIdx, folder] of folders.entries()) {
        if (!folder) {
          throw new NotFoundError({
            message: `Folder with path '${secretPaths[folderIdx]}' in environment '${environment}' not found`
          });
        }

        const folderId = folder.id;
        const secretPath = folder.path;
        let secretsToUpdate = secretsToUpdateGroupByPath[secretPath];
        const secretsToUpdateInDB = await secretDAL.find(
          {
            folderId,
            type: SecretType.Shared,
            $in: {
              [`${TableName.SecretV2}.key` as "key"]: secretsToUpdate.map((el) => el.secretKey)
            }
          },
          { tx }
        );
        if (secretsToUpdateInDB.length !== secretsToUpdate.length && updateMode === SecretUpdateMode.FailOnNotFound)
          throw new NotFoundError({
            message: `Secret does not exist: ${diff(
              secretsToUpdate.map((el) => el.secretKey),
              secretsToUpdateInDB.map((el) => el.key)
            ).join(", ")} in path ${folder.path}`
          });

        const secretsToUpdateInDBGroupedByKey = groupBy(secretsToUpdateInDB, (i) => i.key);
        const secretsToCreate = secretsToUpdate.filter((el) => !secretsToUpdateInDBGroupedByKey?.[el.secretKey]);
        secretsToUpdate = secretsToUpdate.filter((el) => secretsToUpdateInDBGroupedByKey?.[el.secretKey]);

        secretsToUpdateInDB.forEach((el) => {
          permission.assert({
            action: ProjectPermissionSecretActions.Edit,
            subject: ProjectPermissionSub.Secrets,
            fields: {
              environment,
              secretPath,
              secretName: el.key,
              secretTags: el.tags.map((i) => i.slug)
            }
          });

          if (el.isHoneyTokenSecret) {
            const input = secretsToUpdateGroupByPath[secretPath].find((i) => i.secretKey === el.key);

            if (input) {
              if (input.newSecretName) {
                delete input.newSecretName;
              }
              if (input.secretValue !== undefined) {
                delete input.secretValue;
              }
            }
          }

          if (el.isRotatedSecret) {
            const input = secretsToUpdateGroupByPath[secretPath].find((i) => i.secretKey === el.key);

            if (input) {
              if (input.newSecretName) {
                delete input.newSecretName;
              }
              if (input.secretValue !== undefined) {
                delete input.secretValue;
              }
            }
          }
        });

        // get all tags
        // get all tags (include create + update in upsert)
        const allInputSecrets = [...secretsToUpdate, ...secretsToCreate];

        const sanitizedTagIds = [...new Set(allInputSecrets.flatMap(({ tagIds = [] }) => tagIds))];

        const tags = sanitizedTagIds.length ? await secretTagDAL.findManyTagsById(projectId, sanitizedTagIds, tx) : [];
        if (tags.length !== sanitizedTagIds.length) throw new NotFoundError({ message: "Tag not found" });
        const tagsGroupByID = groupBy(tags, (i) => i.id);

        // check create permission allowed in upsert mode
        if (updateMode === SecretUpdateMode.Upsert) {
          secretsToCreate.forEach((el) => {
            permission.assert({
              action: ProjectPermissionSecretActions.Create,
              subject: ProjectPermissionSub.Secrets,
              fields: {
                environment,
                secretPath,
                secretName: el.secretKey,
                secretTags: (el.tagIds || []).map((i) => tagsGroupByID[i][0].slug)
              }
            });
          });
        }

        // check again to avoid non authorized tags are removed
        secretsToUpdate.forEach((el) => {
          permission.assert({
            action: ProjectPermissionSecretActions.Edit,
            subject: ProjectPermissionSub.Secrets,
            fields: {
              environment,
              secretPath,
              secretName: el.secretKey,
              secretTags: (el.tagIds || []).map((i) => tagsGroupByID[i][0].slug)
            }
          });
        });

        // now find any secret that needs to update its name
        // same process as above
        const secretsWithNewName = secretsToUpdate.filter(({ newSecretName }) => Boolean(newSecretName));
        if (secretsWithNewName.length) {
          const secrets = await secretDAL.find(
            {
              folderId,
              type: SecretType.Shared,
              $in: {
                [`${TableName.SecretV2}.key` as "key"]: secretsWithNewName.map((el) => el.newSecretName as string)
              }
            },
            { tx }
          );
          if (secrets.length)
            throw new BadRequestError({
              message: `Secret with new name already exists: ${secretsWithNewName
                .map((el) => el.newSecretName)
                .join(", ")}`
            });

          secretsWithNewName.forEach((el) => {
            permission.assert({
              action: ProjectPermissionSecretActions.Create,
              subject: ProjectPermissionSub.Secrets,
              fields: {
                environment,
                secretPath,
                secretName: el.newSecretName as string,
                secretTags: (el.tagIds || []).map((i) => tagsGroupByID[i][0].slug)
              }
            });
          });
        }
        // now get all secret references made and validate the permission
        const secretReferencesGroupByInputSecretKey: Record<string, ReturnType<typeof getAllSecretReferences>> = {};
        const secretReferences: TSecretReference[] = [];
        secretsToUpdate.concat(SecretUpdateMode.Upsert === updateMode ? secretsToCreate : []).forEach((el) => {
          if (el.secretValue) {
            const references = getAllSecretReferences(el.secretValue);
            secretReferencesGroupByInputSecretKey[el.secretKey] = references;
            secretReferences.push(...references.nestedReferences);
            references.localReferences.forEach((localRefKey) => {
              secretReferences.push({ secretKey: localRefKey, secretPath, environment });
            });
          }
        });
        await $validateSecretReferences(projectId, permission, secretReferences, tx);

        const project = await requestMemoize(requestMemoKeys.projectFindById(projectId), () =>
          projectDAL.findById(projectId)
        );
        await scanSecretPolicyViolations(
          projectId,
          secretPath,
          secretsToUpdate
            .filter((el) => el.secretValue)
            .map((el) => ({
              secretKey: el.newSecretName || el.secretKey,
              secretValue: el.secretValue as string
            })),
          project.secretDetectionIgnoreValues || []
        );

        // Validate against secret validation rules for all secrets being updated or created (upsert)
        const secretsToValidate = [
          ...secretsToUpdate
            .filter((el) => el.secretValue || el.newSecretName)
            .map((el) => ({
              key: el.newSecretName || el.secretKey,
              value: el.secretValue,
              secretId: secretsToUpdateInDBGroupedByKey[el.secretKey]?.[0]?.id
            })),
          ...(updateMode === SecretUpdateMode.Upsert
            ? secretsToCreate.map((el) => ({ key: el.secretKey, value: el.secretValue }))
            : [])
        ];
        if (secretsToValidate.length) {
          // eslint-disable-next-line no-await-in-loop
          await $validateSecrets(
            {
              projectId,
              environment,
              envId: folder.envId,
              secretPath,
              secrets: secretsToValidate
            },
            permission,
            tx
          );
        }

        const secretKeyUpdates: {
          secretId: string;
          oldSecretKey: string;
          newSecretKey: string;
        }[] = [];

        const inputSecretsForUpdate = await Promise.all(
          secretsToUpdate.map(async (el) => {
            const originalSecret = secretsToUpdateInDBGroupedByKey[el.secretKey][0];
            const shouldUpdateValue = !originalSecret.isRotatedSecret && typeof el.secretValue !== "undefined";
            const shouldUpdateName = !originalSecret.isRotatedSecret && el.newSecretName;

            if (shouldUpdateName && el.newSecretName && originalSecret.type === SecretType.Shared) {
              secretKeyUpdates.push({
                secretId: originalSecret.id,
                oldSecretKey: originalSecret.key,
                newSecretKey: el.newSecretName
              });
            }

            const encryptedValue =
              shouldUpdateValue && el.secretValue !== undefined
                ? {
                    encryptedValue: secretManagerEncryptor({ plainText: Buffer.from(el.secretValue) }).cipherTextBlob,
                    references: secretReferencesGroupByInputSecretKey[el.secretKey]?.nestedReferences,
                    blindIndexes: await blindIndexer.generateBlindIndexes(Buffer.from(el.secretValue))
                  }
                : {};

            return {
              filter: { id: originalSecret.id, type: SecretType.Shared },
              data: {
                encryptedComment: setKnexStringValue(
                  el.secretComment,
                  (value) => secretManagerEncryptor({ plainText: Buffer.from(value) }).cipherTextBlob
                ),
                skipMultilineEncoding: el.skipMultilineEncoding,
                key: shouldUpdateName ? el.newSecretName : el.secretKey,
                tags: el.tagIds,
                secretMetadata: el?.secretMetadata?.map((meta) => ({
                  key: meta.key,
                  [meta.isEncrypted ? "encryptedValue" : "value"]: meta.isEncrypted
                    ? secretManagerEncryptor({ plainText: Buffer.from(meta.value) }).cipherTextBlob
                    : meta.value
                })),
                ...encryptedValue
              }
            };
          })
        );

        // Renames rewrite references afterwards, which can shrink the folder again, so the folder is checked once both
        // ran, unless the caller already checks it for its whole operation.
        const finishRenameFolderSizeCheck =
          !deferFolderSizeCheck && secretKeyUpdates.length
            ? await startDeferredFolderSizeCheck(() => secretDAL.sumSecretBytesInFolder(folderId, tx), {
                environment,
                secretPath
              })
            : undefined;
        const bulkUpdatedSecrets = await fnSecretBulkUpdate({
          folderId,
          eventEmitter,
          eventScope: { projectId, environment, secretPath },
          orgId: actor.org.id,
          folderCommitService,
          tx,
          commitChanges,
          inputSecrets: inputSecretsForUpdate,
          secretDAL,
          secretVersionDAL,
          secretTagDAL,
          secretVersionTagDAL,
          actor: {
            type: actor.principal.type,
            actorId: actor.principal.id
          },
          resourceMetadataDAL,
          deferFolderSizeCheck: deferFolderSizeCheck || Boolean(finishRenameFolderSizeCheck)
        });
        if (!providedTx || deferredPinnedImportSyncs) {
          changedPinnedImportIds.push(
            ...(await secretImportVersionService.movePinsOfUpdatedSecrets(
              {
                sourceFolderId: folderId,
                secretIds: bulkUpdatedSecrets.filter((el) => el.type === SecretType.Shared).map((el) => el.id),
                projectId,
                actor: actor.principal.type
              },
              tx
            ))
          );
        }

        if (secretKeyUpdates.length) {
          const referenceRewrites = new Map<string, TRewrittenSecret>();
          for await (const secretKeyUpdate of secretKeyUpdates) {
            await fnUpdateSecretLinkedReferences({
              orgId: actor.org.id,
              projectId,
              environment,
              secretPath,
              folderId,
              secretId: secretKeyUpdate.secretId,
              oldSecretKey: secretKeyUpdate.oldSecretKey,
              newSecretKey: secretKeyUpdate.newSecretKey,
              secretDAL,
              secretVersionDAL,
              folderCommitService,
              folderDAL,
              secretQueueService,
              eventEmitter,
              encryptor: ({ plainText }) => secretManagerEncryptor({ plainText }),
              decryptor: ({ cipherTextBlob }) => secretManagerDecryptor({ cipherTextBlob }),
              blindIndexer,
              tx,
              deferredSyncs: referenceSyncs,
              collectRewrites: referenceRewrites
            });
          }
          await assertRewrittenSecretsWithinSizeLimits({
            rewrites: referenceRewrites.values(),
            deferredFolderIds: [folderId],
            sumSecretBytesInFolder: (rewrittenFolderId) => secretDAL.sumSecretBytesInFolder(rewrittenFolderId, tx)
          });
        }
        if (finishRenameFolderSizeCheck) await finishRenameFolderSizeCheck();

        updatedSecrets.push(
          ...bulkUpdatedSecrets.map((el, i) => ({
            ...el,
            secretPath: folder.path,
            secretMetadata: secretsToUpdate?.[i].secretMetadata
          }))
        );

        if (updateMode === SecretUpdateMode.Upsert) {
          const inputSecretsForCreate = await Promise.all(
            secretsToCreate.map(async (el) => {
              const references = secretReferencesGroupByInputSecretKey[el.secretKey]?.nestedReferences;
              const blindIndexes = await (el.secretValue
                ? blindIndexer.generateBlindIndexes(Buffer.from(el.secretValue))
                : null);

              return {
                version: 1,
                encryptedComment: setKnexStringValue(
                  el.secretComment,
                  (value) => secretManagerEncryptor({ plainText: Buffer.from(value) }).cipherTextBlob
                ),
                encryptedValue: el.secretValue
                  ? secretManagerEncryptor({ plainText: Buffer.from(el.secretValue) }).cipherTextBlob
                  : undefined,
                skipMultilineEncoding: el.skipMultilineEncoding,
                key: el.secretKey,
                tagIds: el.tagIds,
                references,
                secretMetadata: el?.secretMetadata?.map((meta) => ({
                  key: meta.key,
                  [meta.isEncrypted ? "encryptedValue" : "value"]: meta.isEncrypted
                    ? secretManagerEncryptor({ plainText: Buffer.from(meta.value) }).cipherTextBlob
                    : meta.value
                })),
                type: SecretType.Shared,
                blindIndexes
              };
            })
          );

          const bulkInsertedSecrets = await fnSecretBulkInsert({
            inputSecrets: inputSecretsForCreate,
            folderId,
            eventEmitter,
            eventScope: { projectId, environment, secretPath: folder.path },
            orgId: actor.org.id,
            secretDAL,
            resourceMetadataDAL,
            secretVersionDAL,
            secretTagDAL,
            secretVersionTagDAL,
            folderCommitService,
            actor: {
              type: actor.principal.type,
              actorId: actor.principal.id
            },
            tx
          });
          if (!providedTx || deferredPinnedImportSyncs) {
            changedPinnedImportIds.push(
              ...(await secretImportVersionService.pinCreatedSecrets(
                {
                  sourceFolder: { id: folderId, envId: folder.envId, path: folder.path },
                  secretIds: bulkInsertedSecrets.filter((el) => el.type === SecretType.Shared).map((el) => el.id),
                  projectId,
                  actor: actor.principal.type
                },
                tx
              ))
            );
          }

          updatedSecrets.push(
            ...bulkInsertedSecrets.map((el, i) => ({
              ...el,
              secretPath: folder.path,
              secretMetadata: secretsToCreate?.[i]?.secretMetadata
            }))
          );
        }
      }

      pinnedImportIds = changedPinnedImportIds;
      await secretDAL.invalidateSecretCacheByProjectId(projectId, tx);
      return updatedSecrets;
    };

    const updatedSecrets = providedTx
      ? await executeBulkUpdate(providedTx)
      : await secretDAL.transaction(executeBulkUpdate);

    if (ownReferenceSyncs) await queueDeferredReferenceSyncs(secretQueueService, ownReferenceSyncs);

    if (deferredPinnedImportSyncs) {
      deferredPinnedImportSyncs.push(...pinnedImportIds);
    } else {
      await secretImportVersionService.syncPinnedImportDestinations({
        projectId,
        orgId: actor.org.id,
        actor: actor.principal.type,
        actorId: actor.principal.id,
        secretImportIds: pinnedImportIds
      });
    }

    if (!skipPostProcessing) {
      await Promise.allSettled(
        folders.map((el) =>
          el
            ? secretQueueService.syncSecrets({
                actor: actor.principal.type,
                actorId: actor.principal.id,
                secretPath: el.path,
                projectId,
                orgId: actor.org.id,
                environmentSlug: environment,
                environmentName: projectEnvironment.name,
                events: [
                  {
                    type: ProjectEvents.SecretUpdate,
                    secretKeys: updatedSecrets.map((sec) => sec.key),
                    projectId,
                    secretPath: el.path,
                    environment
                  }
                ]
              })
            : undefined
        )
      );
    }

    return updatedSecrets.map((el) => {
      const secretValueHidden = !SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
        environment,
        secretPath: el.secretPath,
        secretName: el.key,
        secretTags: el.tags.map((i) => i.slug)
      });

      return {
        ...reshapeBridgeSecret(
          projectId,
          environment,
          el.secretPath,
          {
            ...el,
            value: el.encryptedValue ? secretManagerDecryptor({ cipherTextBlob: el.encryptedValue }).toString() : "",
            comment: el.encryptedComment
              ? secretManagerDecryptor({ cipherTextBlob: el.encryptedComment }).toString()
              : ""
          },
          secretValueHidden,
          actor.principal.id
        )
      };
    });
  };

  const deleteManySecret = async ({
    secrets: inputSecrets,
    secretPath,
    environment,
    projectId,
    actor,
    tx: providedTx,
    commitChanges,
    skipPostProcessing = false,
    deferredPinnedImportSyncs
  }: TDeleteManySecretDTO & {
    tx?: Knex;
    commitChanges?: TCommitResourceChangeDTO[];
    skipPostProcessing?: boolean;
    deferredPinnedImportSyncs?: string[];
  }) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`,
        name: "DeleteManySecret"
      });
    const folderId = folder.id;

    const secretsToDelete = await secretDAL.find({
      folderId,
      type: SecretType.Shared,
      $in: {
        [`${TableName.SecretV2}.key` as "key"]: inputSecrets.map((el) => el.secretKey)
      }
    });
    const secretsToDeleteSet = new Set(secretsToDelete.map((el) => el.key));
    const requestedKeys = inputSecrets.map((el) => el.secretKey);
    const missingKeys = [...new Set(requestedKeys.filter((key) => !secretsToDeleteSet.has(key)))];
    if (missingKeys.length)
      throw new NotFoundError({
        message: `One or more secrets does not exist: ${missingKeys.join(", ")}`
      });
    if (secretsToDeleteSet.size !== requestedKeys.length) {
      const repeatedKeys = [...new Set(requestedKeys.filter((key, index) => requestedKeys.indexOf(key) !== index))];
      throw new BadRequestError({
        message: `Each secret can only be deleted once per request: ${repeatedKeys.join(", ")}`
      });
    }
    secretsToDelete.forEach((el) => {
      permission.assert({
        action: ProjectPermissionSecretActions.Delete,
        subject: ProjectPermissionSub.Secrets,
        fields: {
          environment,
          secretPath,
          secretName: el.key,
          secretTags: el.tags?.map((i) => i.slug)
        }
      });
    });
    const honeyTokenSecretsToDelete = secretsToDelete.filter((el) => el.isHoneyTokenSecret);
    if (honeyTokenSecretsToDelete.length) {
      throw new BadRequestError({
        message: `Cannot delete honey token secrets: ${honeyTokenSecretsToDelete.map((el) => el.key).join(", ")}`
      });
    }

    let pinnedImportIds: string[] = [];
    const executeBulkDelete = async (tx: Knex) => {
      const modifiedSecretsInDB = await fnSecretBulkDelete({
        secretDAL,
        secretQueueService,
        folderCommitService,
        secretVersionDAL,
        inputSecrets: inputSecrets.map(({ type, secretKey }) => ({
          secretKey,
          type: type || SecretType.Shared
        })),
        projectId,
        folderId,
        eventEmitter,
        eventScope: { projectId, environment, secretPath: folder.path },
        actorId: actor.principal.id,
        actorType: actor.principal.type,
        commitChanges,
        tx
      });
      if (!providedTx || deferredPinnedImportSyncs) {
        pinnedImportIds = await secretImportVersionService.removePinsOfDeletedSecrets(
          {
            secretIds: modifiedSecretsInDB.filter((el) => el.type === SecretType.Shared).map((el) => el.id),
            projectId,
            actor: actor.principal.type
          },
          tx
        );
      }
      await secretDAL.invalidateSecretCacheByProjectId(projectId, tx);
      return modifiedSecretsInDB;
    };

    try {
      const secretsDeleted = providedTx
        ? await executeBulkDelete(providedTx)
        : await secretDAL.transaction(executeBulkDelete);

      if (deferredPinnedImportSyncs) {
        deferredPinnedImportSyncs.push(...pinnedImportIds);
      } else {
        await secretImportVersionService.syncPinnedImportDestinations({
          projectId,
          orgId: actor.org.id,
          actor: actor.principal.type,
          actorId: actor.principal.id,
          secretImportIds: pinnedImportIds
        });
      }

      if (!skipPostProcessing) {
        await secretQueueService.syncSecrets({
          actor: actor.principal.type,
          actorId: actor.principal.id,
          secretPath,
          projectId,
          orgId: actor.org.id,
          environmentSlug: folder.environment.slug,
          environmentName: folder.environment.name,
          events: [
            {
              type: ProjectEvents.SecretDelete,
              secretKeys: secretsDeleted.map((sec) => sec.key),
              projectId,
              secretPath,
              environment
            }
          ]
        });
      }

      const { decryptor: secretManagerDecryptor } = await dataKeysOn(
        kmsDataKeyService,
        providedTx
      ).createCipherPairWithDataKey({ type: KmsDataKey.SecretManager, projectId });
      return secretsDeleted.map((el) => {
        const secretToDeleteMatch = secretsToDelete.find(
          (i) => i.key === el.key && (i.type || SecretType.Shared) === el.type
        );

        const secretValueHidden =
          !secretToDeleteMatch ||
          !SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
            environment,
            secretPath,
            secretName: el.key,
            secretTags: secretToDeleteMatch.tags?.map((i) => i.slug)
          });

        return reshapeBridgeSecret(
          projectId,
          environment,
          secretPath,
          {
            ...el,
            value: el.encryptedValue ? secretManagerDecryptor({ cipherTextBlob: el.encryptedValue }).toString() : "",
            comment: el.encryptedComment
              ? secretManagerDecryptor({ cipherTextBlob: el.encryptedComment }).toString()
              : ""
          },
          secretValueHidden,
          actor.principal.id
        );
      });
    } catch (err) {
      // deferred errors aren't return as DatabaseError
      const error = err as { code: string; table: string };
      if (
        error?.code === DatabaseErrorCode.ForeignKeyViolation &&
        error?.table === TableName.SecretRotationV2SecretMapping
      ) {
        throw new BadRequestError({ message: "Cannot delete rotated secrets" });
      }

      throw err;
    }
  };

  const getSecretVersions = async ({
    actor,
    limit = 20,
    offset = 0,
    secretId,
    secretVersions: secretVersionsFilter
  }: TGetSecretVersionsDTO) => {
    const secret = await secretDAL.findOne({ id: secretId });

    if (!secret) throw new NotFoundError({ message: `Secret with ID '${secretId}' not found` });

    const folder = await folderDAL.findById(secret.folderId);
    if (!folder) throw new NotFoundError({ message: `Folder with ID '${secret.folderId}' not found` });

    const [folderWithPath] = await folderDAL.findSecretPathByFolderIds(folder.projectId, [folder.id]);

    if (!folderWithPath) {
      throw new NotFoundError({ message: `Folder with ID '${folder.id}' not found` });
    }

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: folder.projectId });

    const canRead = permission.can({
      action: ProjectPermissionCommitsActions.Read,
      subject: ProjectPermissionSub.Commits,
      fields: {
        environment: folder.environment.envSlug,
        secretPath: folderWithPath.path
      }
    });

    if (!canRead) throw new ForbiddenRequestError({ message: "You do not have permission to read secret versions" });

    if (secret.type === SecretType.Personal && secret.userId !== actor.principal.id) {
      throw new ForbiddenRequestError({ message: "You are not allowed to access this secret" });
    }

    const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: folder.projectId
    });
    const secretVersions = await secretVersionDAL.findVersionsBySecretIdWithActors({
      secretId,
      projectId: folder.projectId,
      secretVersions: secretVersionsFilter,
      findOpt: {
        limit,
        offset,
        sort: [["createdAt", "desc"]]
      }
    });
    return secretVersions.map((el) => {
      // a version keeps the name and tags it was written with, so the secret as it is now must allow the read too
      const secretValueHidden = [el, secret].some(
        ({ key, tags }) =>
          !SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
            environment: folder.environment.envSlug,
            secretPath: folderWithPath.path,
            secretName: key,
            ...(tags?.length && {
              secretTags: tags.map((tag) => tag.slug)
            })
          })
      );

      return {
        ...reshapeBridgeSecret(
          folder.projectId,
          folder.environment.envSlug,
          folderWithPath.path,
          {
            ...el,
            value: el.encryptedValue ? secretManagerDecryptor({ cipherTextBlob: el.encryptedValue }).toString() : "",
            comment: el.encryptedComment
              ? secretManagerDecryptor({ cipherTextBlob: el.encryptedComment }).toString()
              : ""
          },
          secretValueHidden,
          actor.principal.id
        ),
        redactedByActor: el.isRedacted
          ? {
              username: el.redactedByUserName,
              email: el.redactedByUserEmail,
              projectMembershipId: el.redactedByMembershipId
            }
          : null,
        isRedacted: el.isRedacted,
        redactedAt: el.redactedAt || null,
        redactedByUserId: el.redactedByUserId || null
      };
    });
  };

  // this is a backfilling API for secret references
  // what it does is it will go through all the secret values and parse all references
  // populate the secret reference to do sync integrations
  const backfillSecretReferences = async ({ projectId, actor }: TBackFillSecretReferencesDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    if (!permission.hasRole({ slug: ProjectMembershipRole.Admin }))
      throw new ForbiddenRequestError({ message: "Only admins are allowed to take this action" });

    const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    await secretDAL.transaction(async (tx) => {
      const secrets = await secretDAL.findAllProjectSecretValues(projectId, tx);
      await secretDAL.upsertSecretReferences(
        secrets
          .filter((el) => Boolean(el.encryptedValue))
          .map(({ id, encryptedValue }) => ({
            secretId: id,
            references: encryptedValue
              ? getAllSecretReferences(secretManagerDecryptor({ cipherTextBlob: encryptedValue }).toString())
                  .nestedReferences
              : []
          })),
        tx
      );
    });

    return { message: "Successfully backfilled secret references" };
  };

  const dispatchSecretMoveSideEffects = async ({
    projectId,
    orgId,
    actor,
    actorId,
    sourceFolder,
    destinationFolder,
    isSourceUpdated,
    isDestinationUpdated,
    referenceSyncs
  }: TDispatchSecretMoveSideEffectsDTO) => {
    await queueDeferredReferenceSyncs(secretQueueService, referenceSyncs);

    if (isDestinationUpdated) {
      await secretQueueService.syncSecrets({
        projectId,
        orgId,
        secretPath: destinationFolder.path,
        environmentSlug: destinationFolder.environment.slug,
        environmentName: destinationFolder.environment.name,
        actorId,
        actor,
        events: [
          {
            type: ProjectEvents.SecretImportMutation,
            projectId,
            secretPath: destinationFolder.path,
            environment: destinationFolder.environment.slug
          }
        ]
      });
    }

    if (isSourceUpdated) {
      await secretQueueService.syncSecrets({
        projectId,
        orgId,
        secretPath: sourceFolder.path,
        environmentSlug: sourceFolder.environment.slug,
        environmentName: sourceFolder.environment.name,
        actorId,
        actor,
        events: [
          {
            type: ProjectEvents.SecretImportMutation,
            projectId,
            secretPath: sourceFolder.path,
            environment: sourceFolder.environment.slug
          }
        ]
      });
    }
  };

  const moveSecrets = async (dto: TMoveSecretsDTO) => {
    const result = await secretDAL.transaction((tx) =>
      fnSecretMoveInTransaction({
        ...dto,
        tx,
        secretsPermissionService,
        kmsDataKeyService,
        folderDAL,
        secretDAL,
        secretVersionDAL,
        secretTagDAL,
        secretVersionTagDAL,
        resourceMetadataDAL,
        folderCommitService,
        eventEmitter,
        secretChangePolicyService,
        secretChangeRequestService,
        secretQueueService,
        reminderService,
        secretValidationRuleService
      })
    );

    if (result.isDestinationUpdated || result.isSourceUpdated) {
      await secretDAL.invalidateSecretCacheByProjectId(dto.projectId);
    }

    await dispatchSecretMoveSideEffects({
      projectId: dto.projectId,
      orgId: dto.actor.org.id,
      actor: dto.actor.principal.type,
      actorId: dto.actor.principal.id,
      ...result
    });

    return {
      projectId: dto.projectId,
      isSourceUpdated: result.isSourceUpdated,
      isDestinationUpdated: result.isDestinationUpdated
    };
  };

  const getSecretReferenceTree = async ({
    environment,
    secretPath,
    projectId,
    actor,
    secretName
  }: TGetSecretReferencesTreeDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder) throw new NotFoundError({ message: `Secret with name '${secretName}' not found` });
    const folderId = folder.id;

    const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });

    const secret = await secretDAL.findOne({
      folderId,
      key: secretName,
      type: SecretType.Shared
    });

    if (!secret) throw new NotFoundError({ message: `Secret with name '${secretName}' not found` });

    SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
      environment,
      secretPath,
      secretName,
      secretTags: (secret?.tags || []).map((el) => el.slug)
    });

    const decryptedSecretValue = secret?.encryptedValue
      ? secretManagerDecryptor({ cipherTextBlob: secret.encryptedValue }).toString()
      : "";

    const { getExpandedSecretStackTrace } = expandSecretReferencesFactory({
      projectId,
      folderDAL,
      secretDAL,
      decryptSecretValue: (value) => (value ? secretManagerDecryptor({ cipherTextBlob: value }).toString() : undefined),
      canExpandValue: (expandEnvironment, expandSecretPath, expandSecretName, expandSecretTags) =>
        SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
          environment: expandEnvironment,
          secretPath: expandSecretPath,
          secretName: expandSecretName,
          secretTags: expandSecretTags
        }),
      actorOrgId: actor.org.id,
      orgDAL,
      projectFolderGrantDAL,
      projectDAL,
      kmsDataKeyService
    });

    if (
      !SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
        environment,
        secretPath,
        secretName,
        secretTags: (secret?.tags || []).map((el) => el.slug)
      })
    ) {
      throw new ForbiddenRequestError({
        message: `Unable to get secret reference tree for secret with key '${secretName}', because you don't have permission to view secret value.`
      });
    }

    const { expandedValue, stackTrace } = await getExpandedSecretStackTrace({
      environment,
      secretPath,
      value: decryptedSecretValue,
      secretKey: secretName
    });

    return { tree: stackTrace, value: expandedValue, secret };
  };

  const getSecretReferenceDependencyTree = async ({
    projectId,
    secretName,
    environment,
    secretPath,
    actor
  }: TGetSecretReferencesTreeDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder) {
      throw new NotFoundError({
        message: "Folder not found for the given environment slug & secret path",
        name: "GetSecretReferences"
      });
    }

    const secret = await secretDAL.findOne({
      folderId: folder.id,
      key: secretName,
      type: SecretType.Shared
    });

    if (!secret) {
      throw new NotFoundError({ message: `Secret with name '${secretName}' not found` });
    }

    SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
      environment,
      secretPath,
      secretName,
      secretTags: (secret?.tags || []).map((el) => el.slug)
    });

    const project = await projectDAL.findById(projectId);
    if (!project) {
      throw new NotFoundError({ message: "Project not found" });
    }

    const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });

    const findSecretsReferencingSecret = async (env: string, path: string, key: string) => {
      const secretFolder = await folderDAL.findBySecretPath(projectId, env, path);
      if (!secretFolder) return [];

      const targetSecret = await secretDAL.findOne({
        folderId: secretFolder.id,
        key,
        type: SecretType.Shared
      });

      if (!targetSecret) return [];

      const nestedSecretReferences = await secretDAL.findReferencedSecretReferencesBySecretKey(
        projectId,
        env,
        path,
        key
      );

      const nestedSecretIds = nestedSecretReferences.map((ref) => ref.secretId);
      const nestedSecrets =
        nestedSecretIds.length > 0
          ? await secretDAL.find({ $in: { [`${TableName.SecretV2}.id` as "id"]: nestedSecretIds } })
          : [];

      const nestedFolderIds = [...new Set(nestedSecrets.map((s) => s.folderId))];
      const nestedFolderPaths =
        nestedFolderIds.length > 0 ? await folderDAL.findSecretPathByFolderIds(projectId, nestedFolderIds) : [];
      const nestedFolderPathMap = new Map(nestedFolderPaths.filter(Boolean).map((fp) => [fp!.id, fp]));

      const secretsInSameFolder = await secretDAL.find({
        folderId: secretFolder.id,
        $notEqual: { [`${TableName.SecretV2}.id` as "id"]: targetSecret.id }
      });

      const localReferencingSecrets = secretsInSameFolder.filter((s) => {
        if (!s.encryptedValue) return false;
        const decryptedValue = secretManagerDecryptor({ cipherTextBlob: s.encryptedValue }).toString();
        const { localReferences } = getAllSecretReferences(decryptedValue);
        return localReferences.includes(key);
      });

      const results: Array<{
        key: string;
        environment: string;
        secretPath: string;
        tags: Array<{ slug: string }>;
      }> = [];

      for (const nestedSecret of nestedSecrets) {
        const folderPath = nestedFolderPathMap.get(nestedSecret.folderId);
        if (folderPath) {
          results.push({
            key: nestedSecret.key,
            environment: folderPath.environmentSlug,
            secretPath: folderPath.path,
            tags: nestedSecret.tags || []
          });
        }
      }

      for (const localSecret of localReferencingSecrets) {
        results.push({
          key: localSecret.key,
          environment: env,
          secretPath: path,
          tags: localSecret.tags || []
        });
      }

      return results;
    };

    const findCrossProjectSecretsReferencingSecret = async (env: string, path: string, key: string) => {
      const sourceFolder = await folderDAL.findBySecretPath(projectId, env, path);
      if (!sourceFolder) return [];

      const crossProjectRefs = await secretDAL.findCrossProjectSecretReferencesByTargetSecretKey(
        project.slug,
        env,
        path,
        key,
        project.orgId
      );

      if (!crossProjectRefs.length) return [];

      const grants = await projectFolderGrantDAL.find({
        sourceProjectId: projectId,
        sourceFolderId: sourceFolder.id
      });
      const grantedTargetProjectIds = new Set(grants.map((g) => g.targetProjectId));

      const refsByProject = new Map<string, typeof crossProjectRefs>();
      for (const ref of crossProjectRefs) {
        const refProjectId = ref.referencingProjectId;
        if (!grantedTargetProjectIds.has(refProjectId)) {
          // eslint-disable-next-line no-continue
          continue;
        }
        const existing = refsByProject.get(refProjectId) || [];
        existing.push(ref);
        refsByProject.set(refProjectId, existing);
      }

      const results: Array<{
        key: string;
        environment: string;
        secretPath: string;
        project: { id: string; slug: string; name: string };
      }> = [];

      const refProjectIds = [...refsByProject.keys()];
      const refProjects = refProjectIds.length > 0 ? await projectDAL.find({ $in: { id: refProjectIds } }) : [];
      const projectInfoMap = new Map(refProjects.map((p) => [p.id, { id: p.id, slug: p.slug, name: p.name }]));

      for (const [refProjectId, refs] of refsByProject) {
        const projectInfo = projectInfoMap.get(refProjectId);
        if (!projectInfo) {
          // eslint-disable-next-line no-continue
          continue;
        }

        const folderIds = [...new Set(refs.map((r) => r.folderId))];
        // eslint-disable-next-line no-await-in-loop
        const folderPaths = await folderDAL.findSecretPathByFolderIds(refProjectId, folderIds);
        const folderPathMap = new Map(folderPaths.filter(Boolean).map((fp) => [fp!.id, fp]));

        for (const ref of refs) {
          const folderPath = folderPathMap.get(ref.folderId);
          if (folderPath) {
            results.push({
              key: ref.secretVKey,
              environment: folderPath.environmentSlug,
              secretPath: folderPath.path,
              project: projectInfo
            });
          }
        }
      }

      return results;
    };

    const createSecretId = (env: string, path: string, key: string) => `${env}:${path}:${key}`;
    const visitedSecrets = new Set<string>();
    const MAX_DEPTH = 10;

    type DependencyNode = {
      key: string;
      environment: string;
      secretPath: string;
      project?: { id: string; slug: string; name: string };
      children: DependencyNode[];
    };

    const buildDependencyTree = async (
      env: string,
      path: string,
      key: string,
      depth: number
    ): Promise<DependencyNode> => {
      const node: DependencyNode = {
        key,
        environment: env,
        secretPath: path,
        children: []
      };

      const secretId = createSecretId(env, path, key);

      if (visitedSecrets.has(secretId) || depth >= MAX_DEPTH) {
        return node;
      }

      visitedSecrets.add(secretId);

      const referencingSecrets = await findSecretsReferencingSecret(env, path, key);

      for await (const refSecret of referencingSecrets) {
        const hasAccess = SecretReadAccess.can(permission, ProjectPermissionSecretActions.DescribeSecret, {
          environment: refSecret.environment,
          secretPath: refSecret.secretPath,
          secretName: refSecret.key,
          secretTags: refSecret.tags.map((t) => t.slug)
        });

        if (hasAccess) {
          const childNode = await buildDependencyTree(
            refSecret.environment,
            refSecret.secretPath,
            refSecret.key,
            depth + 1
          );
          node.children.push(childNode);
        }
      }

      const crossProjectRefs = await findCrossProjectSecretsReferencingSecret(env, path, key);
      for (const crossRef of crossProjectRefs) {
        node.children.push({
          key: crossRef.key,
          environment: crossRef.environment,
          secretPath: crossRef.secretPath,
          project: crossRef.project,
          children: []
        });
      }

      return node;
    };

    const tree = await buildDependencyTree(environment, secretPath, secretName, 0);

    return { tree };
  };

  const getSecretVersionsByIds = async ({
    actor,
    secretId,
    secretVersionNumbers,
    secretPath,
    envId,
    projectId
  }: TGetSecretVersionsDTO & {
    secretVersionNumbers: string[];
    secretPath: string;
    envId: string;
    projectId: string;
  }) => {
    const environment = await projectEnvDAL.findOne({ id: envId, projectId });

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const canRead = permission.can({
      action: ProjectPermissionCommitsActions.Read,
      subject: ProjectPermissionSub.Commits,
      fields: {
        environment: environment.slug,
        secretPath
      }
    });

    if (!canRead) throw new ForbiddenRequestError({ message: "You do not have permission to read secret versions" });

    const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    const secretVersions = await secretVersionDAL.findVersionsBySecretIdWithActors({
      secretId,
      projectId,
      secretVersions: secretVersionNumbers
    });
    // a version keeps the name and tags it was written with, so the secret as it is now must allow the read too;
    // commits keep the versions of deleted secrets, which only have their own
    const secret = await secretDAL.findOne({ id: secretId });
    return secretVersions
      .filter((el) => !el.userId || el.userId === actor.principal.id)
      .map((el) => {
        const secretValueHidden = [el, secret ?? el].some(
          ({ key, tags }) =>
            !SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
              environment: environment.slug,
              secretPath,
              secretName: key,
              ...(tags?.length && {
                secretTags: tags.map((tag) => tag.slug)
              })
            })
        );

        return {
          ...reshapeBridgeSecret(
            projectId,
            environment.slug,
            secretPath,
            {
              ...el,
              secretMetadata: (Array.isArray(el.metadata)
                ? (el.metadata as { key: string; value?: string; encryptedValue: string }[])
                : []
              ).map((meta) => ({
                isEncrypted: Boolean(meta.encryptedValue),
                key: meta.key,
                value: meta.encryptedValue
                  ? secretManagerDecryptor({ cipherTextBlob: Buffer.from(meta.encryptedValue, "base64") }).toString()
                  : meta.value || ""
              })),
              value: el.encryptedValue ? secretManagerDecryptor({ cipherTextBlob: el.encryptedValue }).toString() : "",
              comment: el.encryptedComment
                ? secretManagerDecryptor({ cipherTextBlob: el.encryptedComment }).toString()
                : ""
            },
            secretValueHidden
          ),
          isRedacted: el.isRedacted,
          redactedAt: el.redactedAt || null,
          redactedByUserId: el.redactedByUserId || null
        };
      });
  };

  const findSecretIdsByFolderIdAndKeys = async ({ folderId, keys }: { folderId: string; keys: string[] }) => {
    const secrets = await secretDAL.find({ folderId, $in: { [`${TableName.SecretV2}.key` as "key"]: keys } });
    return secrets.map((el) => ({ id: el.id, key: el.key }));
  };

  const redactSecretVersionValue = async ({ versionId, actor }: TRedactSecretVersionValueDTO) => {
    const secretVersion = await secretVersionDAL.findOne({ id: versionId });

    if (!secretVersion) {
      throw new NotFoundError({ message: `Secret version with ID '${versionId}' not found` });
    }
    const secret = await secretDAL.findOne({ id: secretVersion.secretId });

    if (!secret) {
      throw new NotFoundError({ message: `Secret with ID '${secretVersion.secretId}' not found` });
    }

    const [folderWithPath] = await folderDAL.findSecretPathByFolderIds(secretVersion.projectId, [
      secretVersion.folderId
    ]);

    if (!folderWithPath) {
      throw new NotFoundError({ message: `Folder path for folder with ID '${secretVersion.folderId}' not found` });
    }

    const { permission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: secretVersion.projectId
    });

    permission.assert({
      action: ProjectPermissionSecretActions.Edit,
      subject: ProjectPermissionSub.Secrets,
      fields: {
        environment: folderWithPath.environmentSlug,
        secretPath: folderWithPath.path,
        secretName: secret.key,
        secretTags: secret.tags.map((i) => i.slug)
      }
    });

    if (secret.type === SecretType.Personal && secret.userId !== actor.principal.id) {
      throw new ForbiddenRequestError({ message: "You are not allowed to access this secret" });
    }

    if (secretVersion.isRedacted) {
      throw new BadRequestError({ message: `Secret version with ID '${versionId}' is already redacted` });
    }

    // check if its the latest version
    const latestVersions = await secretVersionDAL.findByIdsWithLatestVersion(secretVersion.folderId, [
      secretVersion.secretId
    ]);

    const latestVersion = latestVersions[secretVersion.secretId];

    if (!latestVersion) {
      throw new BadRequestError({ message: "Failed to find latest version" });
    }

    if (latestVersion.version === secretVersion.version) {
      throw new BadRequestError({ message: "Cannot redact the latest version" });
    }

    const { encryptor: secretManagerEncryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: secretVersion.projectId
    });
    // we need to encrypt it, even though its an empty string, or there'll be decryption errors when we try to decrypt the value of the secret version
    const encryptedValue = secretManagerEncryptor({ plainText: Buffer.from("") }).cipherTextBlob;

    const updatedSecretVersion = await secretVersionDAL.updateById(versionId, {
      encryptedValue,
      secretValueBlindIndex: null,
      secretValueOrgBlindIndex: null,
      isRedacted: true,
      redactedAt: new Date(),
      redactedByUserId: actor.principal.id
    });

    // Cascade redaction to child versions (replicated secret versions)
    const MAX_REDACTION_DEPTH = 100;
    const visitedVersionIds = new Set<string>();

    const redactChildVersions = async (parentVersionIds: string[], depth = 0): Promise<void> => {
      if (!parentVersionIds.length) return;
      if (depth >= MAX_REDACTION_DEPTH) {
        logger.warn(
          { versionId, depth, maxDepth: MAX_REDACTION_DEPTH },
          "Max redaction depth reached, stopping cascade"
        );
        return;
      }

      const childVersions = await secretVersionDAL.findByParentVersionIds(parentVersionIds);
      if (!childVersions.length) return;

      // filter out already visited versions to prevent infinite loops
      const unvisitedChildren = childVersions.filter((cv) => !visitedVersionIds.has(cv.id));
      if (!unvisitedChildren.length) return;

      // mark versions as visited
      unvisitedChildren.forEach((cv) => visitedVersionIds.add(cv.id));

      // redact all child versions that aren't already redacted
      const childVersionIdsToRedact = unvisitedChildren.filter((cv) => !cv.isRedacted).map((cv) => cv.id);

      if (childVersionIdsToRedact.length) {
        await secretVersionDAL.update(
          { $in: { id: childVersionIdsToRedact } },
          {
            encryptedValue,
            isRedacted: true,
            redactedAt: new Date(),
            redactedByUserId: actor.principal.id
          }
        );
      }

      // recursively redact grandchildren
      await redactChildVersions(
        unvisitedChildren.map((cv) => cv.id),
        depth + 1
      );
    };

    await redactChildVersions([versionId]);

    return {
      secretVersion: updatedSecretVersion,
      projectId: secretVersion.projectId,
      environment: folderWithPath.environmentSlug,
      secretPath: folderWithPath.path,
      secretKey: secret.key,
      secretId: secret.id
    };
  };

  return {
    createSecret: withSecretMetrics(createSecret, { duration: "write", write: "create" }),
    deleteSecret: withSecretMetrics(deleteSecret, { duration: "write", write: "delete" }),
    updateSecret: withSecretMetrics(updateSecret, { duration: "write", write: "update" }),
    createManySecret: withSecretMetrics(createManySecret, { duration: "write", write: "create" }),
    updateManySecret: withSecretMetrics(updateManySecret, { duration: "write", write: "update" }),
    deleteManySecret: withSecretMetrics(deleteManySecret, { duration: "write", write: "delete" }),
    getSecrets: withSecretMetrics(getSecrets, { duration: "read" }),
    getSecretByName,
    getSecretKeyEnvironments,
    getSecretVersions,
    backfillSecretReferences,
    moveSecrets,
    dispatchSecretCreateSideEffects,
    dispatchSecretMoveSideEffects,
    getSecretsCount,
    getSecretsCountMultiEnv,
    getSecretsMultiEnv,
    getSecretReferenceTree,
    getSecretReferenceDependencyTree,
    getSecretsByFolderMappings,
    getSecretById,
    getSecretMetadata,
    getSecretVersionsByIds,
    findSecretIdsByFolderIdAndKeys,
    $validateSecretReferences,
    redactSecretVersionValue
  };
};
