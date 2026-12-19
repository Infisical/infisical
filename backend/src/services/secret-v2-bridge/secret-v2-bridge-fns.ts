import path from "node:path";

import { Knex } from "knex";
import RE2 from "re2";

import { SecretType, TableName, TSecretFolders, TSecretImports, TSecretsV2, TSecretVersionsV2 } from "@app/db/schemas";
import { EventModificationType } from "@app/domains/platform/events/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { ProjectPermissionSecretActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { SecretReadAccess } from "@app/domains/secrets-manager/secrets/ce/module";
import { shouldApplyPolicy } from "@app/ee/services/secret-change-policy/secret-change-policy-fns";
import {
  InternalMetadataType,
  TInternalMetadata
} from "@app/ee/services/secret-change-request/secret-change-request-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError, throwIfAnySettledClientClosed } from "@app/lib/errors";
import { groupBy } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";

import { CommitType, TFolderCommitServiceFactory } from "../folder-commit/folder-commit-service";
import { TOrgDALFactory } from "../org/org-dal";
import { TProjectEnvDALFactory } from "../project-env/project-env-dal";
import { TProjectFolderGrantDALFactory } from "../project-folder-grant/project-folder-grant-dal";
import { TReminderMove } from "../reminder/reminder-types";
import { ResourceMetadataWithEncryptionDTO } from "../resource-metadata/resource-metadata-schema";
import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretImportDALFactory } from "../secret-import/secret-import-dal";
import {
  describeSecretValidationFailures,
  SecretValidationError
} from "../secret-validation-rule/secret-validation-rule-errors";
import { INFISICAL_SECRET_VALUE_HIDDEN_MASK } from "../secret/secret-fns";
import { TSecretQueueFactory } from "../secret/secret-queue";
import { TSecretBlindIndexer, TSecretValueBlindIndexes } from "./secret-blind-index-fns";
import { emitSecretsModified, secretModifiedEvents } from "./secret-events";
import {
  expandSecretReferencesFactory,
  getAllSecretReferences,
  throwIfAnySettledExpansionTooLarge
} from "./secret-reference-fns";
import {
  addSecretFolderBytes,
  assertFolderBytesWithinLimit,
  assertRewrittenSecretsWithinSizeLimits,
  assertSecretValuesWithinSizeLimit,
  isSecretSizeLimitActive,
  recordRewrittenSecret,
  secretFolderBytes,
  startDeferredFolderSizeCheck,
  TRewrittenSecret
} from "./secret-size-limit-fns";
import { TSecretV2BridgeDALFactory } from "./secret-v2-bridge-dal";
import {
  SecretOperations,
  TFnSecretBulkDelete,
  TFnSecretBulkInsert,
  TFnSecretBulkUpdate,
  TFnSecretMove,
  TFnSecretMoveInTransaction,
  TFnSecretMoveResult
} from "./secret-v2-bridge-types";
import { TSecretVersionV2DALFactory } from "./secret-version-dal";
import { prepareSecretWriteCiphers } from "./secret-write-cipher-fns";

const BULK_BATCH_SIZE = 500;

const RESERVED_REPLICATION_IMPORT_REGEX = new RE2("/__reserve_replication_([a-f0-9-]{36})");

// these functions are special functions shared by a couple of resources
// used by secret approval, rotation or anywhere in which secret needs to modified
export const fnSecretBulkInsert = async ({
  // TODO: Pick types here
  folderId,
  commitChanges,
  orgId,
  inputSecrets,
  secretDAL,
  secretVersionDAL,
  resourceMetadataDAL,
  secretTagDAL,
  secretVersionTagDAL,
  folderCommitService,
  eventEmitter,
  eventScope,
  actor,
  tx,
  providerGeneratedValues,
  deferFolderSizeCheck,
  replicatedValues
}: TFnSecretBulkInsert) => {
  const sanitizedInputSecrets = inputSecrets.map(
    ({
      skipMultilineEncoding,
      type,
      key,
      userId,
      encryptedComment,
      version,
      reminderNote,
      encryptedValue,
      reminderRepeatDays,
      blindIndexes
    }) => ({
      skipMultilineEncoding,
      type,
      key,
      userId,
      encryptedComment,
      version,
      reminderNote,
      encryptedValue,
      reminderRepeatDays,
      secretValueBlindIndex: blindIndexes?.secretValueBlindIndex ?? null,
      secretValueOrgBlindIndex: blindIndexes?.secretValueOrgBlindIndex ?? null
    })
  );

  const userActorId = actor && actor.type === ActorType.USER ? actor.actorId : undefined;
  const identityActorId = actor && actor.type === ActorType.IDENTITY ? actor.actorId : undefined;
  const actorType = actor?.type || ActorType.PLATFORM;

  if (!replicatedValues) {
    assertSecretValuesWithinSizeLimit(sanitizedInputSecrets, {
      providerGenerated: providerGeneratedValues,
      scope: eventScope
    });
  }
  if (
    !providerGeneratedValues &&
    !replicatedValues &&
    !deferFolderSizeCheck &&
    inputSecrets.length &&
    isSecretSizeLimitActive()
  ) {
    const folderBytesBefore = await secretDAL.sumSecretBytesInFolder(folderId, tx);
    assertFolderBytesWithinLimit({
      before: folderBytesBefore,
      after: addSecretFolderBytes(folderBytesBefore, inputSecrets),
      scope: eventScope
    });
  }

  const insertData = sanitizedInputSecrets.map((el) => ({ ...el, folderId }));
  const newSecrets: TSecretsV2[] = [];
  for (let i = 0; i < insertData.length; i += BULK_BATCH_SIZE) {
    const batch = insertData.slice(i, i + BULK_BATCH_SIZE);
    // eslint-disable-next-line no-await-in-loop
    const batchResult = await secretDAL.insertMany(batch, tx);
    newSecrets.push(...batchResult);
  }

  const newSecretGroupedByKeyName = groupBy(newSecrets, (item) => item.key);
  const newSecretTags = inputSecrets.flatMap(({ tagIds: secretTags = [], key }) =>
    secretTags.map((tag) => ({
      [`${TableName.SecretTag}Id` as const]: tag,
      [`${TableName.SecretV2}Id` as const]: newSecretGroupedByKeyName[key][0].id
    }))
  );

  const versionData = sanitizedInputSecrets.map((el, index) => ({
    ...el,
    folderId,
    userActorId,
    identityActorId,
    actorType,
    metadata: inputSecrets?.[index]?.secretMetadata
      ? JSON.stringify(
          inputSecrets?.[index]?.secretMetadata?.map((meta) => ({
            key: meta.key,
            value: meta?.value,
            encryptedValue: meta?.encryptedValue?.toString("base64")
          }))
        )
      : null,
    secretId: newSecretGroupedByKeyName[el.key][0].id,
    parentVersionId: inputSecrets?.[index]?.parentSecretVersionId
  }));
  const secretVersions: TSecretVersionsV2[] = [];
  for (let i = 0; i < versionData.length; i += BULK_BATCH_SIZE) {
    const batch = versionData.slice(i, i + BULK_BATCH_SIZE);
    // eslint-disable-next-line no-await-in-loop
    const batchResult = await secretVersionDAL.insertMany(batch, tx);
    secretVersions.push(...batchResult);
  }

  const changes = secretVersions
    .filter(({ type }) => type === SecretType.Shared)
    .map((sv) => ({
      type: CommitType.ADD,
      secretVersionId: sv.id
    }));

  if (changes.length > 0) {
    if (commitChanges) {
      commitChanges.push(...changes);
    } else {
      await folderCommitService.createCommit(
        {
          actor: {
            type: actorType || ActorType.PLATFORM,
            metadata: {
              id: actor?.actorId
            }
          },
          message: "Secret Created",
          folderId,
          changes
        },
        tx
      );
    }
  }

  await secretDAL.upsertSecretReferences(
    inputSecrets.map(({ references = [], key }) => ({
      secretId: newSecretGroupedByKeyName[key][0].id,
      references
    })),
    tx
  );

  await resourceMetadataDAL.insertMany(
    inputSecrets.flatMap(({ key: secretKey, secretMetadata }) => {
      if (secretMetadata) {
        return secretMetadata.map(({ key, value, encryptedValue }) => ({
          key,
          value,
          encryptedValue,
          secretId: newSecretGroupedByKeyName[secretKey][0].id,
          orgId
        }));
      }
      return [];
    }),
    tx
  );

  if (newSecretTags.length) {
    const secTags = await secretTagDAL.saveTagsToSecretV2(newSecretTags, tx);
    const secVersionsGroupBySecId = groupBy(secretVersions, (i) => i.secretId);

    const newSecretVersionTags = secTags.flatMap(({ secrets_v2Id, secret_tagsId }) => ({
      [`${TableName.SecretVersionV2}Id` as const]: secVersionsGroupBySecId[secrets_v2Id][0].id,
      [`${TableName.SecretTag}Id` as const]: secret_tagsId
    }));

    await secretVersionTagDAL.insertMany(newSecretVersionTags, tx);
  }

  const secretsWithTags = await secretDAL.find(
    {
      $in: {
        [`${TableName.SecretV2}.id` as "id"]: newSecrets.map((s) => s.id)
      }
    },
    { tx }
  );

  await emitSecretsModified(
    eventEmitter,
    { ...eventScope, modificationType: EventModificationType.Created },
    newSecrets,
    tx
  );

  return secretsWithTags.map((secret) => ({ ...secret, _id: secret.id }));
};

export const fnSecretBulkUpdate = async ({
  tx,
  inputSecrets,
  folderId,
  commitChanges,
  orgId,
  secretDAL,
  secretVersionDAL,
  folderCommitService,
  secretTagDAL,
  secretVersionTagDAL,
  resourceMetadataDAL,
  eventEmitter,
  eventScope,
  actor,
  providerGeneratedValues,
  deferFolderSizeCheck,
  replicatedValues
}: TFnSecretBulkUpdate) => {
  const userActorId = actor && actor?.type === ActorType.USER ? actor?.actorId : undefined;
  const identityActorId = actor && actor?.type === ActorType.IDENTITY ? actor?.actorId : undefined;
  const actorType = actor?.type || ActorType.PLATFORM;

  const sanitizedInputSecrets = inputSecrets.map(
    ({
      filter,
      data: { skipMultilineEncoding, type, key, encryptedValue, userId, encryptedComment, blindIndexes }
    }) => ({
      filter: { ...filter, folderId },
      data: {
        skipMultilineEncoding,
        type,
        key,
        userId,
        encryptedComment,
        encryptedValue,
        // undefined means this update carries no value, so the columns are left out of the UPDATE
        // entirely. Writing null here instead would wipe the digests on a rename or comment edit.
        ...(blindIndexes === undefined
          ? {}
          : {
              secretValueBlindIndex: blindIndexes?.secretValueBlindIndex ?? null,
              secretValueOrgBlindIndex: blindIndexes?.secretValueOrgBlindIndex ?? null
            })
      }
    })
  );

  if (!replicatedValues) {
    assertSecretValuesWithinSizeLimit(
      sanitizedInputSecrets.map(({ filter, data }) => ({
        key: data.key ?? filter.key,
        encryptedValue: data.encryptedValue
      })),
      { providerGenerated: providerGeneratedValues, scope: eventScope }
    );
  }
  // Which row a filter matches is only known after the update, so compare the folder's size before and after it
  // and let the transaction roll the update back.
  const changesFolderSize =
    !providerGeneratedValues &&
    !replicatedValues &&
    !deferFolderSizeCheck &&
    isSecretSizeLimitActive() &&
    inputSecrets.some(
      ({ data }) =>
        data.encryptedValue !== undefined ||
        data.encryptedComment !== undefined ||
        data.key !== undefined ||
        data.secretMetadata !== undefined
    );
  const folderBytesBefore = changesFolderSize ? await secretDAL.sumSecretBytesInFolder(folderId, tx) : undefined;

  // const allHaveIds = sanitizedInputSecrets.every((s): s is typeof s & { filter: { id: string } } => !!s.filter.id);
  const newSecrets = await secretDAL.bulkUpdate(sanitizedInputSecrets, tx);

  const versionData = newSecrets.map(
    (
      {
        skipMultilineEncoding,
        type,
        key,
        userId,
        encryptedComment,
        version,
        encryptedValue,
        secretValueBlindIndex,
        secretValueOrgBlindIndex,
        id: secretId
      },
      index
    ) => ({
      skipMultilineEncoding,
      type,
      key,
      userId,
      encryptedComment,
      version,
      metadata:
        JSON.stringify(
          inputSecrets?.[index]?.data?.secretMetadata?.map((meta) => ({
            key: meta.key,
            value: meta?.value,
            encryptedValue: meta?.encryptedValue?.toString("base64")
          }))
        ) || null,
      encryptedValue,
      secretValueBlindIndex,
      secretValueOrgBlindIndex,
      folderId,
      secretId,
      userActorId,
      identityActorId,
      actorType,
      parentVersionId: inputSecrets?.[index]?.data?.parentSecretVersionId
    })
  );
  const secretVersions: TSecretVersionsV2[] = [];
  for (let i = 0; i < versionData.length; i += BULK_BATCH_SIZE) {
    const batch = versionData.slice(i, i + BULK_BATCH_SIZE);
    // eslint-disable-next-line no-await-in-loop
    const batchResult = await secretVersionDAL.insertMany(batch, tx);
    secretVersions.push(...batchResult);
  }

  await secretDAL.upsertSecretReferences(
    inputSecrets
      .filter(({ data: { references } }) => Boolean(references))
      .map(({ data: { references = [] } }, i) => ({
        secretId: newSecrets[i].id,
        references
      })),
    tx
  );
  const secsUpdatedTag = inputSecrets.flatMap(({ data: { tags } }, i) =>
    tags !== undefined ? { tags, secretId: newSecrets[i].id } : []
  );

  if (secsUpdatedTag.length) {
    await secretTagDAL.deleteTagsToSecretV2(
      { $in: { secrets_v2Id: secsUpdatedTag.map(({ secretId }) => secretId) } },
      tx
    );
    const newSecretTags = secsUpdatedTag.flatMap(({ tags: secretTags = [], secretId }) =>
      secretTags.map((tag) => ({
        [`${TableName.SecretTag}Id` as const]: tag,
        [`${TableName.SecretV2}Id` as const]: secretId
      }))
    );
    if (newSecretTags.length) {
      const secTags = await secretTagDAL.saveTagsToSecretV2(newSecretTags, tx);
      const secVersionsGroupBySecId = groupBy(secretVersions, (i) => i.secretId);
      const newSecretVersionTags = secTags.flatMap(({ secrets_v2Id, secret_tagsId }) => ({
        [`${TableName.SecretVersionV2}Id` as const]: secVersionsGroupBySecId[secrets_v2Id][0].id,
        [`${TableName.SecretTag}Id` as const]: secret_tagsId
      }));
      await secretVersionTagDAL.insertMany(newSecretVersionTags, tx);
    }
  }

  const inputSecretIdsWithMetadata = inputSecrets
    .filter((sec) => Boolean(sec.data.secretMetadata))
    .map((sec) => sec.filter.id);

  await resourceMetadataDAL.delete(
    {
      $in: {
        secretId: inputSecretIdsWithMetadata
      }
    },
    tx
  );

  await resourceMetadataDAL.insertMany(
    inputSecrets.flatMap(({ filter: { id }, data: { secretMetadata } }) => {
      if (secretMetadata) {
        return secretMetadata.map(({ key, value, encryptedValue }) => ({
          key,
          value,
          encryptedValue,
          secretId: id,
          orgId
        }));
      }
      return [];
    }),
    tx
  );

  // After the metadata is replaced too, since it counts toward the folder.
  if (folderBytesBefore) {
    assertFolderBytesWithinLimit({
      before: folderBytesBefore,
      after: await secretDAL.sumSecretBytesInFolder(folderId, tx),
      scope: eventScope
    });
  }

  const secretsWithTags = await secretDAL.find(
    {
      $in: {
        [`${TableName.SecretV2}.id` as "id"]: newSecrets.map((s) => s.id)
      }
    },
    { tx }
  );

  const changes = secretVersions
    .filter(({ type }) => type === SecretType.Shared)
    .map((sv) => ({
      type: CommitType.ADD,
      isUpdate: true,
      secretVersionId: sv.id
    }));
  if (changes.length > 0) {
    if (commitChanges) {
      commitChanges.push(...changes);
    } else {
      await folderCommitService.createCommit(
        {
          actor: {
            type: actorType || ActorType.PLATFORM,
            metadata: {
              id: actor?.actorId
            }
          },
          message: "Secret Updated",
          folderId,
          changes
        },
        tx
      );
    }
  }

  await emitSecretsModified(
    eventEmitter,
    { ...eventScope, modificationType: EventModificationType.Updated },
    newSecrets,
    tx
  );

  return secretsWithTags.map((secret) => ({ ...secret, _id: secret.id }));
};

export const fnSecretBulkDelete = async ({
  folderId,
  inputSecrets,
  tx,
  actorId,
  actorType,
  secretDAL,
  secretQueueService,
  folderCommitService,
  secretVersionDAL,
  projectId,
  commitChanges,
  eventEmitter,
  eventScope
}: TFnSecretBulkDelete) => {
  const deletedSecrets = await secretDAL.deleteMany(
    inputSecrets.map(({ type, secretKey }) => ({
      key: secretKey,
      type
    })),
    folderId,
    actorId,
    tx
  );

  await Promise.all(
    deletedSecrets
      .filter(({ type }) => type === SecretType.Shared)
      .map(({ id }) => secretQueueService.removeSecretReminder({ secretId: id, projectId }, tx))
  );

  const secretVersions = await secretVersionDAL.findLatestVersionMany(
    folderId,
    deletedSecrets.map(({ id }) => id),
    tx
  );

  const changes = deletedSecrets
    .filter(({ type, id }) => type === SecretType.Shared && secretVersions[id])
    .map(({ id }) => ({
      type: CommitType.DELETE,
      secretVersionId: secretVersions[id]?.id
    }));

  if (changes.length > 0) {
    if (commitChanges) {
      commitChanges.push(...changes);
    } else {
      await folderCommitService.createCommit(
        {
          actor: {
            type: actorType || ActorType.PLATFORM,
            metadata: {
              id: actorId
            }
          },
          message: "Secret Deleted",
          folderId,
          changes
        },
        tx
      );
    }
  }

  await emitSecretsModified(
    eventEmitter,
    { ...eventScope, modificationType: EventModificationType.Deleted },
    deletedSecrets,
    tx
  );

  return deletedSecrets;
};

// Introduce a new interface for mapping parent IDs to their children
interface FolderMap {
  [parentId: string]: TSecretFolders[];
}
export const buildHierarchy = (folders: TSecretFolders[]): FolderMap => {
  const map: FolderMap = {};
  map.null = []; // Initialize mapping for root directory

  folders.forEach((folder) => {
    const parentId = folder.parentId || "null";
    if (!map[parentId]) {
      map[parentId] = [];
    }
    map[parentId].push(folder);
  });

  return map;
};

const GENERATE_PATHS_MAX_DEPTH = 20;
const GENERATE_PATHS_MAX_LOGGED_FOLDER_IDS = 5;

// Depth-first pre-order: each folder, then its subtree, in children order.
export const generatePaths = (
  map: FolderMap,
  parentId: string = "null",
  basePath: string = "",
  currentDepth: number = 0
): { path: string; folderId: string }[] => {
  const paths: { path: string; folderId: string }[] = [];
  const depthLimitedFolderIds: string[] = [];
  let depthLimitedFolderCount = 0;

  const visit = (visitParentId: string, visitBasePath: string, depth: number) => {
    const children = map[visitParentId || "null"] || [];

    for (const child of children) {
      // Determine if this is the root folder of the environment. If no parentId is present and the name is root, it's the root folder
      const isRootFolder = child.name === "root" && !child.parentId;

      const currPath =
        // eslint-disable-next-line no-nested-ternary
        visitBasePath === "" ? (isRootFolder ? "/" : `/${child.name}`) : `${visitBasePath}/${child.name}`;

      paths.push({
        path: currPath,
        folderId: child.id
      });

      // Circuit breaker: a parentId cycle in the folder data would otherwise recurse forever.
      if (depth >= GENERATE_PATHS_MAX_DEPTH) {
        if (map[child.id]?.length) {
          depthLimitedFolderCount += 1;
          if (depthLimitedFolderIds.length < GENERATE_PATHS_MAX_LOGGED_FOLDER_IDS) {
            depthLimitedFolderIds.push(child.id);
          }
        }
      } else {
        visit(child.id, currPath, depth + 1);
      }
    }
  };

  visit(parentId, basePath, currentDepth);

  if (depthLimitedFolderCount > 0) {
    logger.info(
      `generatePaths: Recursion depth exceeded ${GENERATE_PATHS_MAX_DEPTH}, skipping deeper folders [depthLimitedFolderCount=${depthLimitedFolderCount}] [pathCount=${paths.length}] [sampleFolderIds=${depthLimitedFolderIds.join(",")}]`
    );
  }

  return paths;
};

type TExpandableSecret = {
  secretKey: string;
  secretPath: string;
  secretValue: string;
  skipMultilineEncoding?: boolean | null;
};

export type TSecretReferenceExpansionError = { path: string; error: string };

// Expands every secret's value in place and returns one entry per failed expansion, tagged with the
// secret's path. Throws ClientClosedRequestError instead when any expansion stopped on a client
// disconnect, since those would otherwise be reported as reference errors, and rethrows a secret
// too large to expand so the caller does not report it as denied access.
export const expandSecretReferencesGroupedByPath = async <T extends TExpandableSecret>({
  secrets,
  environment,
  expandSecretReferences
}: {
  secrets: T[];
  environment: string;
  expandSecretReferences: (input: {
    value?: string;
    secretPath: string;
    environment: string;
    skipMultilineEncoding?: boolean | null;
    secretKey: string;
  }) => Promise<string | undefined>;
}): Promise<TSecretReferenceExpansionError[]> => {
  const secretsGroupByPath = groupBy(secrets, (i) => i.secretPath);
  // One key list shared by the promise fan-out and the error mapping, so result indexes always line up.
  const groupedPaths = Object.keys(secretsGroupByPath);

  const settledPromises = await Promise.allSettled(
    groupedPaths.map((groupedPath) =>
      Promise.allSettled(
        secretsGroupByPath[groupedPath].map(async (secret) => {
          const expandedSecretValue = await expandSecretReferences({
            value: secret.secretValue,
            secretPath: groupedPath,
            environment,
            skipMultilineEncoding: secret.skipMultilineEncoding,
            secretKey: secret.secretKey
          });
          // eslint-disable-next-line no-param-reassign
          secret.secretValue = expandedSecretValue || "";
        })
      )
    )
  );

  const settledResults = settledPromises.flatMap((outerResult) =>
    outerResult.status === "fulfilled" ? outerResult.value : [outerResult]
  );
  throwIfAnySettledClientClosed(settledResults);
  throwIfAnySettledExpansionTooLarge(settledResults);

  const errors: TSecretReferenceExpansionError[] = [];
  settledPromises.forEach((outerResult, outerIndex) => {
    const groupedPath = groupedPaths[outerIndex];

    if (outerResult.status === "rejected") {
      errors.push({
        path: groupedPath,
        error: `Failed to process secret group: ${outerResult.reason}`
      });
      return;
    }

    outerResult.value.forEach((innerResult) => {
      if (innerResult.status === "rejected") {
        errors.push({
          path: groupedPath,
          error: (innerResult.reason as Error).message
        });
      }
    });
  });

  return errors;
};

type TRecursivelyFetchSecretsFromFoldersArg = {
  folderDAL: Pick<TSecretFolderDALFactory, "find">;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "findOne">;
  projectId: string;
  environment: string;
  currentPath: string;
};

export const recursivelyGetSecretPaths = async ({
  folderDAL,
  projectEnvDAL,
  projectId,
  environment,
  currentPath
}: TRecursivelyFetchSecretsFromFoldersArg) => {
  const env = await projectEnvDAL.findOne({
    projectId,
    slug: environment
  });

  if (!env) {
    throw new NotFoundError({
      message: `Environment with slug '${environment}' in project with ID ${projectId} not found`
    });
  }

  // Fetch all folders in env once with a single query
  const folders = await folderDAL.find({
    envId: env.id,
    isReserved: false
  });

  // Build the folder hierarchy map
  const folderMap = buildHierarchy(folders);

  // Generate the paths paths and normalize the root path to /
  const paths = generatePaths(folderMap).map((p) => ({
    path: p.path === "/" ? p.path : p.path.substring(1),
    folderId: p.folderId
  }));

  // path relative will start with ../ if its outside directory
  const pathsInCurrentDirectory = paths.filter((folder) => !path.relative(currentPath, folder.path).startsWith(".."));

  return pathsInCurrentDirectory;
};

export type TSecretReferenceTraceNode = {
  key: string;
  value?: string;
  environment: string;
  secretPath: string;
  children: TSecretReferenceTraceNode[];
};

export const reshapeBridgeSecret = (
  projectId: string,
  environment: string,
  secretPath: string,
  secret: Omit<TSecretsV2, "encryptedValue" | "encryptedComment"> & {
    value: string;
    comment: string;
    userActorName?: string | null;
    identityActorName?: string | null;
    userActorId?: string | null;
    identityActorId?: string | null;
    membershipId?: string | null;
    groupId?: string | null;
    actorType?: string | null;
    tags?: {
      id: string;
      slug: string;
      color?: string | null;
      name: string;
    }[];
    secretMetadata?: ResourceMetadataWithEncryptionDTO;
    isRotatedSecret?: boolean;
    isHoneyTokenSecret?: boolean;
    rotationId?: string;
  },
  secretValueHidden: boolean,
  // a personal override is only ever readable by its owner, so unmasking one requires proving who is asking
  actorUserId?: string | null
) => ({
  secretKey: secret.key,
  secretPath,
  workspace: projectId,
  projectId,
  environment,
  secretComment: secret.comment || "",
  version: secret.version,
  type: secret.type,
  _id: secret.id,
  id: secret.id,
  user: secret.userId,
  actor: secret.actorType
    ? {
        actorType: secret.actorType,
        actorId: secret.userActorId || secret.identityActorId,
        name: secret.identityActorName || secret.userActorName,
        membershipId: secret.membershipId,
        groupId: secret.groupId
      }
    : undefined,
  tags: secret.tags,
  skipMultilineEncoding: secret.skipMultilineEncoding,
  secretReminderRepeatDays: secret.reminderRepeatDays,
  secretReminderNote: secret.reminderNote,
  metadata: secret.metadata,
  secretMetadata: secret.secretMetadata,
  createdAt: secret.createdAt,
  updatedAt: secret.updatedAt,
  isRotatedSecret: secret.isRotatedSecret,
  isHoneyTokenSecret: secret.isHoneyTokenSecret,
  rotationId: secret.rotationId,
  ...(secretValueHidden
    ? {
        secretValue:
          secret.type === SecretType.Personal && Boolean(actorUserId) && secret.userId === actorUserId
            ? secret.value
            : INFISICAL_SECRET_VALUE_HIDDEN_MASK,
        secretValueHidden: true
      }
    : {
        secretValue: secret.value || "",
        secretValueHidden: false
      })
});

function escapeRegex(str: string): string {
  return str.replace(new RE2(/[.*+?^${}()|[\]\\]/g), "\\$&");
}

const emitSecretsUpdatedByFolder = (
  eventEmitter: TEventEmitter,
  projectId: string,
  folderPaths: ({ id: string; environmentSlug: string; path: string } | undefined)[],
  updatedSecretsByFolder: ReadonlyMap<string, { secret: { id: string; type: string } }[]>,
  tx?: Knex
) =>
  eventEmitter.emit(
    folderPaths.flatMap((folder) =>
      folder
        ? secretModifiedEvents(
            {
              projectId,
              environment: folder.environmentSlug,
              secretPath: folder.path,
              modificationType: EventModificationType.Updated
            },
            (updatedSecretsByFolder.get(folder.id) ?? []).map(({ secret }) => secret)
          )
        : []
    ),
    tx
  );

type TFnUpdateSecretLinkedReferences = {
  orgId: string;
  projectId: string;
  environment: string;
  secretPath: string;
  folderId: string;
  oldSecretKey: string;
  newSecretKey: string;
  secretId: string;
  secretDAL: Pick<
    TSecretV2BridgeDALFactory,
    | "find"
    | "updateById"
    | "upsertSecretReferences"
    | "findReferencedSecretReferencesBySecretKey"
    | "updateSecretReferenceSecretKey"
    | "sumSecretBytesInFolder"
  >;
  secretVersionDAL: Pick<TSecretVersionV2DALFactory, "insertMany">;
  folderCommitService: Pick<TFolderCommitServiceFactory, "createCommit">;
  folderDAL: Pick<TSecretFolderDALFactory, "findSecretPathByFolderIds">;
  secretQueueService: Pick<TSecretQueueFactory, "syncSecrets">;
  eventEmitter: TEventEmitter;
  encryptor: (data: { plainText: Buffer }) => { cipherTextBlob: Buffer };
  decryptor: (data: { cipherTextBlob: Buffer }) => Buffer;
  blindIndexer: TSecretBlindIndexer;
  // Required because the size check runs after the rewrites and relies on the rollback to undo them.
  tx: Knex;
  deferredSyncs?: Parameters<TSecretQueueFactory["syncSecrets"]>[0][];
  // Set by a caller that rewrites references more than once in one operation (a batch of renames, a move of several
  // secrets): the rewrites are recorded here instead of checked, and the caller checks their final sizes once with
  // assertRewrittenSecretsWithinSizeLimits, so one rewrite growing a value that a later one shrinks is not refused.
  collectRewrites?: Map<string, TRewrittenSecret>;
};

/**
 * Updates secret references when a secret key is renamed.
 * Handles both local references (same folder) and nested references (cross-folder/environment).
 */
export const fnUpdateSecretLinkedReferences = async ({
  orgId,
  projectId,
  environment,
  secretPath,
  folderId,
  oldSecretKey,
  newSecretKey,
  secretId,
  secretDAL,
  secretVersionDAL,
  folderCommitService,
  folderDAL,
  secretQueueService,
  eventEmitter,
  encryptor,
  decryptor,
  blindIndexer,
  tx,
  deferredSyncs,
  collectRewrites
}: TFnUpdateSecretLinkedReferences) => {
  // case: nested references, can be inferred directly from the secret references table
  const nestedSecretReferences = await secretDAL.findReferencedSecretReferencesBySecretKey(
    projectId,
    environment,
    secretPath,
    oldSecretKey,
    tx
  );

  // case: local references, not stored in the db, we need to scan the folder to find secrets that reference the old secret ky
  const secretsInSameFolder = await secretDAL.find(
    {
      folderId,
      $notEqual: { [`${TableName.SecretV2}.id` as "id"]: secretId }
    },
    { tx }
  );

  const secretIdsToUpdateFromNested = nestedSecretReferences.map((el) => el.secretId);

  // for local refs, we need to check each secret in the folder
  const secretsToCheck = secretsInSameFolder.filter((s) => !secretIdsToUpdateFromNested.includes(s.id));

  const nestedSecretsToUpdate =
    secretIdsToUpdateFromNested.length > 0
      ? await secretDAL.find({ $in: { [`${TableName.SecretV2}.id` as "id"]: secretIdsToUpdateFromNested } }, { tx })
      : [];

  const allSecretsToUpdate: Array<TSecretsV2> = [...nestedSecretsToUpdate, ...secretsToCheck];

  // Use Map with secretId as key to avoid duplicates when a secret references the renamed secret multiple times
  const updatedSecretsMap: Map<
    string,
    { secret: TSecretsV2; newEncryptedValue: Buffer; newVersion: number; newBlindIndexes: TSecretValueBlindIndexes }
  > = new Map();
  const rewrites = collectRewrites ?? new Map<string, TRewrittenSecret>();

  for await (const secretToUpdate of allSecretsToUpdate) {
    if (!secretToUpdate.encryptedValue) {
      // eslint-disable-next-line no-continue
      continue;
    }

    const originalValue = decryptor({ cipherTextBlob: secretToUpdate.encryptedValue }).toString();
    let newValue = originalValue;

    const { localReferences, nestedReferences } = getAllSecretReferences(originalValue);

    // checkk if this secret references the renamed secret at all (either locally or nested)
    const hasLocalRef = localReferences.includes(oldSecretKey);
    const hasNestedRef = nestedReferences.some(
      (ref) => ref.environment === environment && ref.secretPath === secretPath && ref.secretKey === oldSecretKey
    );

    if (!hasLocalRef && !hasNestedRef) {
      // eslint-disable-next-line no-continue
      continue;
    }

    if (hasLocalRef) {
      newValue = newValue.replace(new RE2(`\\$\\{${escapeRegex(oldSecretKey)}\\}`, "g"), () => `\${${newSecretKey}}`);
    }

    if (hasNestedRef) {
      const pathPart = secretPath === "/" ? "" : `.${secretPath.slice(1).replace(/\//g, ".")}`;

      const oldRef = `\${${environment}${pathPart}.${oldSecretKey}}`;
      const newRef = `\${${environment}${pathPart}.${newSecretKey}}`;

      newValue = newValue.split(oldRef).join(newRef);
    }

    if (newValue !== originalValue) {
      const newValueBuffer = Buffer.from(newValue);
      const newEncryptedValue = encryptor({ plainText: newValueBuffer }).cipherTextBlob;
      const newBlindIndexes = await blindIndexer.generateBlindIndexes(newValueBuffer);

      // Update secret with version increment
      const updatedSecret = await secretDAL.updateById(
        secretToUpdate.id,
        { encryptedValue: newEncryptedValue, ...newBlindIndexes, $incr: { version: 1 } },
        tx
      );

      recordRewrittenSecret(rewrites, secretToUpdate.id, {
        folderId: secretToUpdate.folderId,
        key: secretToUpdate.key,
        personalUserId: secretToUpdate.type === SecretType.Personal ? (secretToUpdate.userId ?? null) : null,
        bytesBefore: Buffer.byteLength(originalValue),
        bytesAfter: newValueBuffer.length
      });

      // Track updated secret by ID to avoid duplicates
      updatedSecretsMap.set(secretToUpdate.id, {
        secret: updatedSecret,
        newEncryptedValue,
        newVersion: updatedSecret.version,
        newBlindIndexes
      });
    }
  }

  if (!collectRewrites) {
    await assertRewrittenSecretsWithinSizeLimits({
      rewrites: rewrites.values(),
      sumSecretBytesInFolder: (rewrittenFolderId) => secretDAL.sumSecretBytesInFolder(rewrittenFolderId, tx)
    });
  }

  // Group updated secrets by folder for commit creation
  const updatedSecretsByFolder: Map<
    string,
    Array<{
      secret: TSecretsV2;
      newEncryptedValue: Buffer;
      newVersion: number;
      newBlindIndexes: TSecretValueBlindIndexes;
    }>
  > = new Map();
  for (const [, data] of updatedSecretsMap) {
    const folderSecrets = updatedSecretsByFolder.get(data.secret.folderId) || [];
    folderSecrets.push(data);
    updatedSecretsByFolder.set(data.secret.folderId, folderSecrets);
  }

  for await (const [updateFolderId, folderSecrets] of updatedSecretsByFolder) {
    const secretVersions = await secretVersionDAL.insertMany(
      folderSecrets.map(({ secret, newEncryptedValue, newVersion, newBlindIndexes }) => ({
        secretId: secret.id,
        version: newVersion,
        key: secret.key,
        encryptedValue: newEncryptedValue,
        encryptedComment: secret.encryptedComment,
        skipMultilineEncoding: secret.skipMultilineEncoding,
        type: secret.type,
        metadata: secret.metadata,
        folderId: secret.folderId,
        userId: secret.userId,
        actorType: ActorType.PLATFORM,
        ...newBlindIndexes
      })),
      tx
    );

    const changes = secretVersions
      .filter(({ type }) => type === SecretType.Shared)
      .map((sv) => ({
        type: CommitType.ADD,
        isUpdate: true,
        secretVersionId: sv.id
      }));

    if (changes.length > 0) {
      await folderCommitService.createCommit(
        {
          actor: {
            type: ActorType.PLATFORM
          },
          message: "Secret references updated after referenced secret(s) was renamed",
          folderId: updateFolderId,
          changes
        },
        tx
      );
    }
  }

  // update the secret references table (only for nested refs)
  await secretDAL.updateSecretReferenceSecretKey(projectId, environment, secretPath, oldSecretKey, newSecretKey, tx);

  const updatedFolderIds = Array.from(updatedSecretsByFolder.keys());
  if (updatedFolderIds.length > 0) {
    const folderPaths = await folderDAL.findSecretPathByFolderIds(projectId, updatedFolderIds, tx);

    await emitSecretsUpdatedByFolder(eventEmitter, projectId, folderPaths, updatedSecretsByFolder, tx);

    await Promise.all(
      folderPaths.map(async (folder) => {
        if (folder) {
          const syncPayload = {
            projectId,
            orgId,
            environmentSlug: folder.environmentSlug,
            environmentName: folder.environmentName,
            secretPath: folder.path,
            actor: ActorType.PLATFORM,
            actorId: ""
          };
          if (deferredSyncs) deferredSyncs.push(syncPayload);
          else await secretQueueService.syncSecrets(syncPayload);
        }
      })
    );
  }
};

// Sends the syncs a reference rewrite collected in deferredSyncs. Runs after the commit, so a sync that fails to queue
// is logged rather than thrown: the change is already saved, and the caller still has its own post-commit work to do.
export const queueDeferredReferenceSyncs = async (
  secretQueueService: Pick<TSecretQueueFactory, "syncSecrets">,
  syncs: Parameters<TSecretQueueFactory["syncSecrets"]>[0][]
) => {
  await Promise.all(
    syncs.map(async (syncPayload) => {
      try {
        await secretQueueService.syncSecrets(syncPayload);
      } catch (error) {
        logger.error(
          error,
          `Failed to queue secret sync for rewritten secret references [projectId=${syncPayload.projectId}] [secretPath=${syncPayload.secretPath}]`
        );
      }
    })
  );
};

type TFnUpdateMovedSecretReferences = {
  orgId: string;
  projectId: string;
  sourceEnvironment: string;
  sourceSecretPath: string;
  sourceFolderId: string;
  destinationEnvironment: string;
  destinationSecretPath: string;
  destinationFolderId: string;
  secretKey: string;
  secretId: string;
  secretDAL: Pick<
    TSecretV2BridgeDALFactory,
    | "find"
    | "findOne"
    | "updateById"
    | "upsertSecretReferences"
    | "findReferencedSecretReferencesBySecretKey"
    | "updateSecretReferenceEnvAndPath"
    | "sumSecretBytesInFolder"
  >;
  secretVersionDAL: Pick<TSecretVersionV2DALFactory, "insertMany">;
  folderCommitService: Pick<TFolderCommitServiceFactory, "createCommit">;
  folderDAL: Pick<TSecretFolderDALFactory, "findSecretPathByFolderIds">;
  secretQueueService: Pick<TSecretQueueFactory, "syncSecrets">;
  eventEmitter: TEventEmitter;
  encryptor: (data: { plainText: Buffer }) => { cipherTextBlob: Buffer };
  decryptor: (data: { cipherTextBlob: Buffer }) => Buffer;
  blindIndexer: TSecretBlindIndexer;
  // Required because the size check runs after the rewrites and relies on the rollback to undo them.
  tx: Knex;
  // Collects the syncs for the rewritten folders so the caller sends them after its transaction commits.
  deferredSyncs?: Parameters<TSecretQueueFactory["syncSecrets"]>[0][];
  // Set by a caller that rewrites references more than once in one operation (a batch of renames, a move of several
  // secrets): the rewrites are recorded here instead of checked, and the caller checks their final sizes once with
  // assertRewrittenSecretsWithinSizeLimits, so one rewrite growing a value that a later one shrinks is not refused.
  collectRewrites?: Map<string, TRewrittenSecret>;
};

/**
 * Updates secret references when a secret is moved from one location to another.
 * Handles three cases:
 * 1. Local to nested: Secret moved out of folder, convert ${secretKey} to ${env.path.secretKey}
 * 2. Nested to nested: Secret moved between folders, update ${oldEnv.oldPath.secretKey} to ${newEnv.newPath.secretKey}
 * 3. Nested to local: Secret moved back to same folder, convert ${env.path.secretKey} to ${secretKey}
 */
export const fnUpdateMovedSecretReferences = async ({
  orgId,
  projectId,
  sourceEnvironment,
  sourceSecretPath,
  sourceFolderId,
  destinationEnvironment,
  destinationSecretPath,
  destinationFolderId,
  secretKey,
  secretId,
  secretDAL,
  secretVersionDAL,
  folderCommitService,
  folderDAL,
  secretQueueService,
  eventEmitter,
  encryptor,
  decryptor,
  blindIndexer,
  tx,
  deferredSyncs,
  collectRewrites
}: TFnUpdateMovedSecretReferences) => {
  // Use Map with secretId as key to avoid duplicates when a secret references multiple moved secrets
  const updatedSecretsMap: Map<
    string,
    { secret: TSecretsV2; newEncryptedValue: Buffer; newVersion: number; newBlindIndexes: TSecretValueBlindIndexes }
  > = new Map();
  const rewrites = collectRewrites ?? new Map<string, TRewrittenSecret>();

  const destPathPart = destinationSecretPath === "/" ? "" : `.${destinationSecretPath.slice(1).replaceAll("/", ".")}`;
  const newNestedRef = `\${${destinationEnvironment}${destPathPart}.${secretKey}}`;

  // case: local references, not stored in the db, we need to scan the folder to find secrets that reference the old secret ky
  const secretsInSourceFolder = await secretDAL.find(
    {
      folderId: sourceFolderId,
      $notEqual: { [`${TableName.SecretV2}.id` as "id"]: secretId }
    },
    { tx }
  );

  const destinationMovedSecret = await secretDAL.findOne({ id: secretId }, tx);

  for await (const secretToUpdate of secretsInSourceFolder) {
    if (!secretToUpdate.encryptedValue) {
      // eslint-disable-next-line no-continue
      continue;
    }

    const originalValue = decryptor({ cipherTextBlob: secretToUpdate.encryptedValue }).toString();
    const { localReferences, nestedReferences } = getAllSecretReferences(originalValue);

    const hasLocalRef = localReferences.includes(secretKey);
    if (!hasLocalRef) {
      // eslint-disable-next-line no-continue
      continue;
    }

    // convert local reference ${secretKey} to nested reference ${destEnv.destPath.secretKey}
    const newValue = originalValue.replace(new RE2(`\\$\\{${escapeRegex(secretKey)}\\}`, "g"), () => newNestedRef);

    if (newValue !== originalValue) {
      const newValueBuffer = Buffer.from(newValue);
      const newEncryptedValue = encryptor({ plainText: newValueBuffer }).cipherTextBlob;
      const newBlindIndexes = await blindIndexer.generateBlindIndexes(newValueBuffer);

      // Update secret with version increment - use $incr to properly increment version
      const updatedSecret = await secretDAL.updateById(
        secretToUpdate.id,
        { encryptedValue: newEncryptedValue, ...newBlindIndexes, $incr: { version: 1 } },
        tx
      );

      recordRewrittenSecret(rewrites, secretToUpdate.id, {
        folderId: secretToUpdate.folderId,
        key: secretToUpdate.key,
        personalUserId: secretToUpdate.type === SecretType.Personal ? (secretToUpdate.userId ?? null) : null,
        bytesBefore: Buffer.byteLength(originalValue),
        bytesAfter: newValueBuffer.length
      });

      // Track updated secret by ID to avoid duplicates
      updatedSecretsMap.set(secretToUpdate.id, {
        secret: updatedSecret,
        newEncryptedValue,
        newVersion: updatedSecret.version,
        newBlindIndexes
      });

      // update the secret references table (only for nested refs)
      const updatedNestedRefs = [
        ...nestedReferences,
        { environment: destinationEnvironment, secretPath: destinationSecretPath, secretKey }
      ];

      await secretDAL.upsertSecretReferences([{ secretId: secretToUpdate.id, references: updatedNestedRefs }], tx);
    }
  }

  // case: nested references, can be inferred directly from the secret references table
  const nestedSecretReferences = await secretDAL.findReferencedSecretReferencesBySecretKey(
    projectId,
    sourceEnvironment,
    sourceSecretPath,
    secretKey,
    tx
  );

  if (nestedSecretReferences.length > 0) {
    const sourcePathPart = sourceSecretPath === "/" ? "" : `.${sourceSecretPath.slice(1).replace(/\//g, ".")}`;
    const oldNestedRef = `\${${sourceEnvironment}${sourcePathPart}.${secretKey}}`;

    // local reference format (for when moved to same folder)
    const localRef = `\${${secretKey}}`;

    const refsInDestFolder = nestedSecretReferences.filter((ref) => ref.folderId === destinationFolderId);
    const refsInOtherFolders = nestedSecretReferences.filter((ref) => ref.folderId !== destinationFolderId);

    if (refsInDestFolder.length > 0) {
      const secretIdsInDestFolder = refsInDestFolder.map((el) => el.secretId);
      const secretsInDestFolder = await secretDAL.find(
        { $in: { [`${TableName.SecretV2}.id` as "id"]: secretIdsInDestFolder } },
        { tx }
      );

      for await (const secretToUpdate of secretsInDestFolder) {
        if (!secretToUpdate.encryptedValue) {
          // eslint-disable-next-line no-continue
          continue;
        }

        const originalValue = decryptor({ cipherTextBlob: secretToUpdate.encryptedValue }).toString();
        const { nestedReferences } = getAllSecretReferences(originalValue);

        // convert nested ref to local ref
        const newValue = originalValue.split(oldNestedRef).join(localRef);

        if (newValue !== originalValue) {
          const newValueBuffer = Buffer.from(newValue);
          const newEncryptedValue = encryptor({ plainText: newValueBuffer }).cipherTextBlob;
          const newBlindIndexes = await blindIndexer.generateBlindIndexes(newValueBuffer);

          // Update secret with version increment
          const updatedSecret = await secretDAL.updateById(
            secretToUpdate.id,
            { encryptedValue: newEncryptedValue, ...newBlindIndexes, $incr: { version: 1 } },
            tx
          );

          recordRewrittenSecret(rewrites, secretToUpdate.id, {
            folderId: secretToUpdate.folderId,
            key: secretToUpdate.key,
            personalUserId: secretToUpdate.type === SecretType.Personal ? (secretToUpdate.userId ?? null) : null,
            bytesBefore: Buffer.byteLength(originalValue),
            bytesAfter: newValueBuffer.length
          });

          // Track updated secret by ID to avoid duplicates
          updatedSecretsMap.set(secretToUpdate.id, {
            secret: updatedSecret,
            newEncryptedValue,
            newVersion: updatedSecret.version,
            newBlindIndexes
          });

          const updatedNestedRefs = nestedReferences.filter(
            (ref) =>
              !(
                ref.environment === sourceEnvironment &&
                ref.secretPath === sourceSecretPath &&
                ref.secretKey === secretKey
              )
          );

          await secretDAL.upsertSecretReferences([{ secretId: secretToUpdate.id, references: updatedNestedRefs }], tx);
        }
      }
    }

    // update nested ref to point to new location
    if (refsInOtherFolders.length > 0) {
      const secretIdsInOtherFolders = refsInOtherFolders.map((el) => el.secretId);
      const secretsInOtherFolders = await secretDAL.find(
        { $in: { [`${TableName.SecretV2}.id` as "id"]: secretIdsInOtherFolders } },
        { tx }
      );

      for await (const secretToUpdate of secretsInOtherFolders) {
        if (!secretToUpdate.encryptedValue) {
          // eslint-disable-next-line no-continue
          continue;
        }

        const originalValue = decryptor({ cipherTextBlob: secretToUpdate.encryptedValue }).toString();
        const { nestedReferences } = getAllSecretReferences(originalValue);

        // replace old nested ref with new nested ref
        const newValue = originalValue.split(oldNestedRef).join(newNestedRef);

        if (newValue !== originalValue) {
          const newValueBuffer = Buffer.from(newValue);
          const newEncryptedValue = encryptor({ plainText: newValueBuffer }).cipherTextBlob;
          const newBlindIndexes = await blindIndexer.generateBlindIndexes(newValueBuffer);

          // Update secret with version increment
          const updatedSecret = await secretDAL.updateById(
            secretToUpdate.id,
            { encryptedValue: newEncryptedValue, ...newBlindIndexes, $incr: { version: 1 } },
            tx
          );

          recordRewrittenSecret(rewrites, secretToUpdate.id, {
            folderId: secretToUpdate.folderId,
            key: secretToUpdate.key,
            personalUserId: secretToUpdate.type === SecretType.Personal ? (secretToUpdate.userId ?? null) : null,
            bytesBefore: Buffer.byteLength(originalValue),
            bytesAfter: newValueBuffer.length
          });

          // Track updated secret by ID to avoid duplicates
          updatedSecretsMap.set(secretToUpdate.id, {
            secret: updatedSecret,
            newEncryptedValue,
            newVersion: updatedSecret.version,
            newBlindIndexes
          });

          const updatedNestedRefs = nestedReferences.map((ref) => {
            if (
              ref.environment === sourceEnvironment &&
              ref.secretPath === sourceSecretPath &&
              ref.secretKey === secretKey
            ) {
              return { environment: destinationEnvironment, secretPath: destinationSecretPath, secretKey };
            }
            return ref;
          });

          await secretDAL.upsertSecretReferences([{ secretId: secretToUpdate.id, references: updatedNestedRefs }], tx);
        }
      }
    }
  }

  // update the moved secret's own references:
  // case 1: local references should become nested references (pointing back to source folder, but only if the referenced secret wasan'tt also moved)
  // case 2: nested references should become local references (if they point to the destination folder)
  if (destinationMovedSecret?.encryptedValue) {
    const movedSecretValue = decryptor({ cipherTextBlob: destinationMovedSecret.encryptedValue }).toString();
    const { localReferences, nestedReferences } = getAllSecretReferences(movedSecretValue);

    let updatedValue = movedSecretValue;
    let valueChanged = false;

    // case 1: convert local references to nested references pointing back to source
    if (localReferences.length > 0) {
      const destinationSecrets = await secretDAL.find({ folderId: destinationFolderId }, { tx });
      const destinationSecretKeys = new Set(destinationSecrets.map((s) => s.key));

      // Build the nested reference prefix for source
      const sourcePathPart = sourceSecretPath === "/" ? "" : `.${sourceSecretPath.slice(1).replace(/\//g, ".")}`;
      const sourceNestedPrefix = `${sourceEnvironment}${sourcePathPart}.`;

      for (const localRef of localReferences) {
        // only convert to nested if the referenced secret doesn't exist in the destination
        if (!destinationSecretKeys.has(localRef)) {
          const localPattern = new RE2(`\\$\\{${escapeRegex(localRef)}\\}`, "g");
          const nestedRef = `\${${sourceNestedPrefix}${localRef}}`;
          updatedValue = updatedValue.replace(localPattern, () => nestedRef);
          valueChanged = true;
        }
      }
    }

    // case 2: convert nested references to local if they point to the destination folder
    for (const nestedRef of nestedReferences) {
      if (nestedRef.environment === destinationEnvironment && nestedRef.secretPath === destinationSecretPath) {
        // this nested reference points to the destination folder, convert to local
        const nestedPathPart =
          nestedRef.secretPath === "/" ? "" : `.${nestedRef.secretPath.slice(1).replace(/\//g, ".")}`;
        const oldNestedRefStr = `\${${nestedRef.environment}${nestedPathPart}.${nestedRef.secretKey}}`;
        const localRefStr = `\${${nestedRef.secretKey}}`;

        updatedValue = updatedValue.split(oldNestedRefStr).join(localRefStr);
        valueChanged = true;
      }
    }

    if (valueChanged) {
      const newValueBuffer = Buffer.from(updatedValue);
      const newEncryptedValue = encryptor({ plainText: newValueBuffer }).cipherTextBlob;
      const newBlindIndexes = await blindIndexer.generateBlindIndexes(newValueBuffer);

      // Update secret with version increment
      const updatedSecret = await secretDAL.updateById(
        destinationMovedSecret.id,
        { encryptedValue: newEncryptedValue, ...newBlindIndexes, $incr: { version: 1 } },
        tx
      );

      recordRewrittenSecret(rewrites, destinationMovedSecret.id, {
        folderId: destinationMovedSecret.folderId,
        key: destinationMovedSecret.key,
        personalUserId:
          destinationMovedSecret.type === SecretType.Personal ? (destinationMovedSecret.userId ?? null) : null,
        bytesBefore: Buffer.byteLength(movedSecretValue),
        bytesAfter: newValueBuffer.length
      });

      // Track updated secret by ID to avoid duplicates
      updatedSecretsMap.set(destinationMovedSecret.id, {
        secret: updatedSecret,
        newEncryptedValue,
        newVersion: updatedSecret.version,
        newBlindIndexes
      });

      const { nestedReferences: finalNestedReferences } = getAllSecretReferences(updatedValue);
      await secretDAL.upsertSecretReferences(
        [{ secretId: destinationMovedSecret.id, references: finalNestedReferences }],
        tx
      );
    }
  }

  if (!collectRewrites) {
    await assertRewrittenSecretsWithinSizeLimits({
      rewrites: rewrites.values(),
      sumSecretBytesInFolder: (rewrittenFolderId) => secretDAL.sumSecretBytesInFolder(rewrittenFolderId, tx)
    });
  }

  // Group updated secrets by folder for commit creation
  const updatedSecretsByFolder: Map<
    string,
    Array<{
      secret: TSecretsV2;
      newEncryptedValue: Buffer;
      newVersion: number;
      newBlindIndexes: TSecretValueBlindIndexes;
    }>
  > = new Map();
  for (const [, data] of updatedSecretsMap) {
    const folderSecrets = updatedSecretsByFolder.get(data.secret.folderId) || [];
    folderSecrets.push(data);
    updatedSecretsByFolder.set(data.secret.folderId, folderSecrets);
  }

  for await (const [updateFolderId, folderSecrets] of updatedSecretsByFolder) {
    const secretVersions = await secretVersionDAL.insertMany(
      folderSecrets.map(({ secret, newEncryptedValue, newVersion, newBlindIndexes }) => ({
        secretId: secret.id,
        version: newVersion,
        key: secret.key,
        encryptedValue: newEncryptedValue,
        encryptedComment: secret.encryptedComment,
        skipMultilineEncoding: secret.skipMultilineEncoding,
        type: secret.type,
        metadata: secret.metadata,
        folderId: secret.folderId,
        userId: secret.userId,
        actorType: ActorType.PLATFORM,
        ...newBlindIndexes
      })),
      tx
    );

    const changes = secretVersions
      .filter(({ type }) => type === SecretType.Shared)
      .map((sv) => ({
        type: CommitType.ADD,
        isUpdate: true,
        secretVersionId: sv.id
      }));

    if (changes.length > 0) {
      await folderCommitService.createCommit(
        {
          actor: {
            type: ActorType.PLATFORM
          },
          message: "Secret references updated after referenced secret(s) was moved to a new location",
          folderId: updateFolderId,
          changes
        },
        tx
      );
    }
  }

  const updatedFolderIds = Array.from(updatedSecretsByFolder.keys());
  if (updatedFolderIds.length > 0) {
    const folderPaths = await folderDAL.findSecretPathByFolderIds(projectId, updatedFolderIds, tx);

    await emitSecretsUpdatedByFolder(eventEmitter, projectId, folderPaths, updatedSecretsByFolder, tx);

    await Promise.all(
      folderPaths.map(async (folder) => {
        if (folder) {
          const syncPayload = {
            projectId,
            orgId,
            environmentSlug: folder.environmentSlug,
            environmentName: folder.environmentName,
            secretPath: folder.path,
            actor: ActorType.PLATFORM,
            actorId: ""
          };
          if (deferredSyncs) deferredSyncs.push(syncPayload);
          else await secretQueueService.syncSecrets(syncPayload);
        }
      })
    );
  }
};

type TCreateFetchFolderSecretsWithImportsArg = {
  projectId: string;
  secretDAL: Pick<TSecretV2BridgeDALFactory, "findByFolderId">;
  secretImportDAL: Pick<TSecretImportDALFactory, "findByFolderIds" | "findByIds">;
  folderDAL: Pick<TSecretFolderDALFactory, "findBySecretPath">;
  // Called with the access coordinates where an imported secret is authorized, never with the source project's
  // coordinates. For same-project imports that is the folder the value lives in; for cross-project imports it is
  // the importing folder, whose ReadValue is checked with this project's role the way fnSecretsV2FromImports uses
  // its accessScope. An imported secret this refuses is left out of the merge entirely, so its value never reaches
  // a reference expansion. A top-level import of the requested folder is not checked here because the caller
  // already checked that folder.
  canReadImportedSecret?: (
    environment: string,
    secretPath: string,
    secretKey: string,
    secretTagSlugs: string[]
  ) => boolean;
  // Cross-project folder imports follow the same rules as fnSecretsV2FromImports: the org must allow sharing,
  // this project must hold a folder grant, and the value must be decrypted with the source project's key.
  // Without these dependencies a cross-project import is skipped rather than read under the wrong project.
  projectFolderGrantDAL?: Pick<TProjectFolderGrantDALFactory, "find">;
  orgDAL?: Pick<TOrgDALFactory, "findOrgById">;
  actorOrgId?: string;
  kmsDataKeyService?: TKmsDataKeyService;
};

// A folder reached on many paths in a diamond is still only fetched once. Depth and visit caps keep a hostile
// import graph from tying up the request even when its folders are all distinct.
const MAX_IMPORT_TRAVERSAL_DEPTH = 100;
const MAX_IMPORT_FOLDER_VISITS = 5000;

// Returns a function that fetches direct secrets for a folder merged with its imported secrets. Direct secrets
// take priority over imports. Folder reads and resolved subtrees are memoized, so a folder reached through two
// siblings of a diamond is fetched once while genuine cycles still stop at the branch that closes them.
export const createFetchFolderSecretsWithImports = ({
  projectId,
  secretDAL,
  secretImportDAL,
  folderDAL,
  canReadImportedSecret,
  projectFolderGrantDAL,
  orgDAL,
  actorOrgId,
  kmsDataKeyService
}: TCreateFetchFolderSecretsWithImportsArg) => {
  type ImportRow = Omit<TSecretImports, "importEnv"> & {
    importEnv: { id: string; slug: string; name: string; projectId?: string };
  };
  type SecretRow = Awaited<ReturnType<TCreateFetchFolderSecretsWithImportsArg["secretDAL"]["findByFolderId"]>>[number];
  // A cross-project row carries the value decrypted with its own project's key. The reference expander reads
  // it instead of decrypting encryptedValue with the importing project's key.
  type FetchedSecretRow = SecretRow & { decryptedValue?: string };
  type FolderCoordinates = { environment: string; secretPath: string };
  type ResolvedImport = {
    folderCoordinates: FolderCoordinates;
    sourceProjectId: string;
    // Where the reader is checked for rows imported from this folder. Same-project and reserved imports are
    // checked at the folder the value lives in. Cross-project imports are checked at the importing folder, never
    // at the source project's coordinates, which this project's role does not govern. Undefined for a top-level
    // import of the requested folder because the caller already checked it.
    accessCoordinates: FolderCoordinates | undefined;
    isCrossProject: boolean;
  };

  const isReadableAt = ({ environment, secretPath }: FolderCoordinates, secret: FetchedSecretRow) =>
    !canReadImportedSecret ||
    canReadImportedSecret(environment, secretPath, secret.key, secret.tags?.map((tag) => tag.slug) ?? []);

  let crossProjectSharingAllowed: boolean | undefined;
  const isCrossProjectSharingAllowed = async () => {
    if (!actorOrgId || !orgDAL) return false;
    if (crossProjectSharingAllowed === undefined) {
      const org = await orgDAL.findOrgById(actorOrgId);
      crossProjectSharingAllowed = org?.allowCrossProjectSecretSharing ?? false;
    }
    return crossProjectSharingAllowed;
  };

  const hasFolderGrant = async (sourceProjectId: string, sourceFolderId: string) => {
    if (!projectFolderGrantDAL || !(await isCrossProjectSharingAllowed())) return false;
    const grants = await projectFolderGrantDAL.find({ sourceProjectId, sourceFolderId, targetProjectId: projectId });
    return grants.length > 0;
  };

  const sourceDecryptors = new Map<string, ((value?: Buffer | null) => string) | undefined>();
  const getSourceDecryptor = async (sourceProjectId: string) => {
    if (!kmsDataKeyService || sourceDecryptors.has(sourceProjectId)) return sourceDecryptors.get(sourceProjectId);
    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: sourceProjectId
    });
    const sourceDecryptor = (value?: Buffer | null) => (value ? decryptor({ cipherTextBlob: value }).toString() : "");
    sourceDecryptors.set(sourceProjectId, sourceDecryptor);
    return sourceDecryptor;
  };

  // Every read is keyed by its logical identity so a folder reached on a hundred paths still hits the database
  // once. Promises are cached, which also collapses concurrent callers of the same lookup.
  const secretRowsByFolder = new Map<string, Promise<SecretRow[]>>();
  const getSecretRows = (folderId: string, userIdArg: string | undefined) => {
    const key = `${folderId}:${userIdArg ?? ""}`;
    let pending = secretRowsByFolder.get(key);
    if (!pending) {
      pending = secretDAL.findByFolderId({ folderId, userId: userIdArg });
      secretRowsByFolder.set(key, pending);
    }
    return pending;
  };

  const importsByFolder = new Map<string, Promise<ImportRow[]>>();
  const getImports = (folderId: string) => {
    let pending = importsByFolder.get(folderId);
    if (!pending) {
      pending = secretImportDAL.findByFolderIds([folderId]).then((rows) => rows as ImportRow[]);
      importsByFolder.set(folderId, pending);
    }
    return pending;
  };

  const referencedImportsById = new Map<string, Promise<ImportRow | undefined>>();
  const getReferencedImport = (id: string) => {
    let pending = referencedImportsById.get(id);
    if (!pending) {
      pending = secretImportDAL.findByIds([id]).then(([referenced]) => referenced as ImportRow | undefined);
      referencedImportsById.set(id, pending);
    }
    return pending;
  };

  const foldersByCoordinates = new Map<string, Promise<Awaited<ReturnType<typeof folderDAL.findBySecretPath>>>>();
  const getFolderByCoordinates = (sourceProjectId: string, environment: string, secretPath: string) => {
    const key = `${sourceProjectId}:${environment}:${secretPath}`;
    let pending = foldersByCoordinates.get(key);
    if (!pending) {
      pending = folderDAL.findBySecretPath(sourceProjectId, environment, secretPath);
      foldersByCoordinates.set(key, pending);
    }
    return pending;
  };

  const grantsBySourceFolder = new Map<string, Promise<boolean>>();
  const hasCachedFolderGrant = (sourceProjectId: string, sourceFolderId: string) => {
    const key = `${sourceProjectId}:${sourceFolderId}`;
    let pending = grantsBySourceFolder.get(key);
    if (!pending) {
      pending = hasFolderGrant(sourceProjectId, sourceFolderId);
      grantsBySourceFolder.set(key, pending);
    }
    return pending;
  };

  const resolveImports = async (
    folderId: string,
    folderProjectId: string,
    importingFolderCoordinates: FolderCoordinates | undefined
  ): Promise<ResolvedImport[]> => {
    const rawImports = await getImports(folderId);
    return Promise.all(
      rawImports.map(async (imp) => {
        const coordinates = { environment: imp.importEnv.slug, secretPath: imp.importPath };
        // A reserved replication row points at a reserved folder in this project. The row it references only
        // supplies the source coordinates users see and that access checks use; the approved values stay in the
        // reserved folder, so the lookup keeps this row's own storage coordinates.
        let reportedCoordinates = coordinates;
        if (imp.isReserved) {
          const match = RESERVED_REPLICATION_IMPORT_REGEX.exec(imp.importPath);
          if (match) {
            const referenced = await getReferencedImport(match[1]);
            if (referenced) {
              reportedCoordinates = { environment: referenced.importEnv.slug, secretPath: referenced.importPath };
            }
          }
        }
        const sourceProjectId = imp.importEnv.projectId ?? folderProjectId;
        // Replication is not supported across projects, so a reserved row is never treated as one.
        const isCrossProject = !imp.isReserved && sourceProjectId !== projectId;
        return {
          folderCoordinates: coordinates,
          sourceProjectId,
          accessCoordinates: isCrossProject ? importingFolderCoordinates : reportedCoordinates,
          isCrossProject
        };
      })
    );
  };

  // A subtree result is only memoized when no cycle was hit anywhere inside it. A subtree that closed a cycle
  // depends on which branch closed it, so it must be recomputed when reached from a different branch.
  type FetchResult = { secrets: FetchedSecretRow[]; cycleFree: boolean };
  const subtreeCache = new Map<string, FetchResult>();
  const getSubtreeKey = (
    folderId: string,
    folderProjectId: string,
    userIdArg: string | undefined,
    importedFrom: FolderCoordinates | undefined
  ) =>
    `${folderProjectId}:${folderId}:${userIdArg ?? ""}:${importedFrom ? `${importedFrom.environment}:${importedFrom.secretPath}` : "-"}`;

  const recursiveFetch = async (
    folderId: string,
    // Where the reader is checked for these rows. Undefined only for the folder the caller asked for, whose own
    // secrets it has already checked. For a cross-project folder this is the importing folder's coordinates, not
    // the source project's coordinates where the values are stored.
    importedFrom: FolderCoordinates | undefined,
    folderProjectId: string,
    userIdArg: string | undefined,
    ancestorFolderIds: Set<string>,
    depth: number,
    consumeVisit: () => boolean
  ): Promise<FetchResult> => {
    // Check the branch first, before any cache or database access, so a cached subtree never resurrects a cycle.
    if (ancestorFolderIds.has(folderId) || depth > MAX_IMPORT_TRAVERSAL_DEPTH) {
      return { secrets: [], cycleFree: false };
    }
    // The visit cap is not a cycle: silently truncating here would drop later, higher-priority imports and let
    // an earlier value win as if the read had succeeded. Fail the request instead of returning partial secrets.
    if (!consumeVisit()) {
      throw new BadRequestError({
        message: `Import traversal exceeded the maximum of ${MAX_IMPORT_FOLDER_VISITS} folder visits`
      });
    }

    const key = getSubtreeKey(folderId, folderProjectId, userIdArg, importedFrom);
    const cached = subtreeCache.get(key);
    if (cached) return cached;

    // Copy per branch: a set shared between siblings treats a folder reached twice on separate branches as a
    // cycle, making the result depend on which sibling happened to get there first.
    const branchFolderIds = new Set(ancestorFolderIds);
    branchFolderIds.add(folderId);

    const emptyResult = { secrets: [] as FetchedSecretRow[], cycleFree: true };
    const isCrossProjectFolder = folderProjectId !== projectId;
    // A foreign folder is only usable when this project holds a grant for it. Its own imports are skipped just
    // as fnSecretsV2FromImports skips them; only this project's folders are followed further.
    if (isCrossProjectFolder && !(await hasCachedFolderGrant(folderProjectId, folderId))) {
      subtreeCache.set(key, emptyResult);
      return emptyResult;
    }
    const sourceDecrypt = isCrossProjectFolder ? await getSourceDecryptor(folderProjectId) : undefined;
    if (isCrossProjectFolder && !sourceDecrypt) {
      subtreeCache.set(key, emptyResult);
      return emptyResult;
    }

    const fetchedSecrets = await getSecretRows(folderId, userIdArg);
    const directSecrets: FetchedSecretRow[] = sourceDecrypt
      ? fetchedSecrets.map((secret) => ({ ...secret, decryptedValue: sourceDecrypt(secret.encryptedValue) }))
      : fetchedSecrets;
    if (isCrossProjectFolder) {
      // The grant plus the reader's ReadValue on the importing folder authorize this read. Check every row at
      // those coordinates, the way fnSecretsV2FromImports checks imported rows through its accessScope. Checking
      // the source project's coordinates instead would deny every grant this project holds, because this project's
      // role does not govern folders in the source project. A top-level import has no importing-folder coordinates
      // here because the caller already checked the requested folder.
      const result = {
        secrets: importedFrom ? directSecrets.filter((secret) => isReadableAt(importedFrom, secret)) : directSecrets,
        cycleFree: true
      };
      subtreeCache.set(key, result);
      return result;
    }

    const readableDirectSecrets = importedFrom
      ? directSecrets.filter((secret) => isReadableAt(importedFrom, secret))
      : directSecrets;
    const resolvedImports = await resolveImports(folderId, folderProjectId, importedFrom);
    if (!resolvedImports.length) {
      const result = { secrets: readableDirectSecrets, cycleFree: true };
      subtreeCache.set(key, result);
      return result;
    }

    const importedFolders = await Promise.all(
      resolvedImports.map(({ folderCoordinates, sourceProjectId }) =>
        getFolderByCoordinates(sourceProjectId, folderCoordinates.environment, folderCoordinates.secretPath)
      )
    );
    // Resolve sequentially: a shared subtree reached by the next import is then served from the cache instead of
    // starting a second concurrent traversal of the same branch, while keeping the merge order deterministic.
    const importedMerged = new Map<string, FetchedSecretRow>();
    let cycleEncountered = false;
    for (let index = 0; index < resolvedImports.length; index += 1) {
      const importedFolder = importedFolders[index];
      if (!importedFolder) continue;
      const imported = resolvedImports[index];
      // eslint-disable-next-line no-await-in-loop
      const childResult = await recursiveFetch(
        importedFolder.id,
        imported.accessCoordinates,
        imported.sourceProjectId,
        userIdArg,
        branchFolderIds,
        depth + 1,
        consumeVisit
      );
      if (!childResult.cycleFree) cycleEncountered = true;
      childResult.secrets.forEach((s) => importedMerged.set(s.key, s));
    }
    // Merge the filtered rows here too: an imported folder that has imports of its own still must not hand
    // back a secret the reader cannot read where it lives.
    readableDirectSecrets.forEach((s) => importedMerged.set(s.key, s));
    const result = { secrets: [...importedMerged.values()], cycleFree: !cycleEncountered };
    if (result.cycleFree) subtreeCache.set(key, result);
    return result;
  };

  return (args: { folderId: string; userId?: string }) => {
    let remainingVisits = MAX_IMPORT_FOLDER_VISITS;
    const consumeVisit = () => {
      if (remainingVisits <= 0) return false;
      remainingVisits -= 1;
      return true;
    };
    return recursiveFetch(args.folderId, undefined, projectId, args.userId, new Set(), 0, consumeVisit).then(
      ({ secrets }) => secrets
    );
  };
};

type TCreateRelativeImportExpanderArg = {
  projectId: string;
  currentEnvironment: string;
  currentSecretPath: string;
  secretDAL: Pick<TSecretV2BridgeDALFactory, "findByFolderId">;
  secretImportDAL: Pick<TSecretImportDALFactory, "findByFolderIds" | "findByIds">;
  folderDAL: Pick<TSecretFolderDALFactory, "findBySecretPath">;
  decryptSecretValue: (value?: Buffer | null) => string;
  canExpandValue: (environment: string, secretPath: string, secretKey: string, secretTagSlugs: string[]) => boolean;
  userId?: string;
  onSecretExpanded?: Parameters<typeof expandSecretReferencesFactory>[0]["onSecretExpanded"];
  abortSignal?: AbortSignal;
  projectFolderGrantDAL?: Pick<TProjectFolderGrantDALFactory, "find">;
  orgDAL?: Pick<TOrgDALFactory, "findOrgById">;
  actorOrgId?: string;
  kmsDataKeyService?: TKmsDataKeyService;
};

export const createRelativeImportExpander = ({
  projectId,
  currentEnvironment,
  currentSecretPath,
  secretDAL,
  secretImportDAL,
  folderDAL,
  decryptSecretValue,
  canExpandValue,
  userId,
  onSecretExpanded,
  abortSignal,
  projectFolderGrantDAL,
  orgDAL,
  actorOrgId,
  kmsDataKeyService
}: TCreateRelativeImportExpanderArg): {
  expandImportedSecretReferences: (inputSecret: {
    value?: string;
    skipMultilineEncoding?: boolean | null;
    secretPath: string;
    environment: string;
    secretKey: string;
  }) => Promise<string | undefined>;
} => {
  const relativeImportExpanders = new Map<string, ReturnType<typeof expandSecretReferencesFactory>>();
  const fetchFolderSecretsWithImports = createFetchFolderSecretsWithImports({
    projectId,
    secretDAL,
    secretImportDAL,
    folderDAL,
    canReadImportedSecret: canExpandValue,
    projectFolderGrantDAL,
    orgDAL,
    actorOrgId,
    kmsDataKeyService
  });

  const getRelativeExpander = (sourceEnvironment: string, sourcePath: string) => {
    const expanderKey = `${sourceEnvironment}:${sourcePath}`;
    if (relativeImportExpanders.has(expanderKey)) return relativeImportExpanders.get(expanderKey)!;

    const virtualFolderId = `__relative_import_${expanderKey}`;
    const keyOriginMap = new Map<string, { environment: string; secretPath: string }>();

    const expander = expandSecretReferencesFactory({
      projectId,
      folderDAL: {
        findBySecretPath: async (pId, env, sPath) => {
          if (env === currentEnvironment && sPath === currentSecretPath) {
            // Intercept current-env lookups and return the virtual merged-folder sentinel
            return { id: virtualFolderId } as unknown as Awaited<ReturnType<typeof folderDAL.findBySecretPath>>;
          }
          return folderDAL.findBySecretPath(pId, env, sPath);
        }
      },
      secretDAL: {
        findByFolderId: async (folderIdArgs) => {
          if (folderIdArgs.folderId !== virtualFolderId) {
            // non-virtual folder (e.g. prod, staging, etc). use import-aware fetch so that local refs within absolute-ref chains can resolve through the env's own secret imports.
            return fetchFolderSecretsWithImports({ folderId: folderIdArgs.folderId, userId: folderIdArgs.userId });
          }
          const [currentFolder, sourceFolder] = await Promise.all([
            folderDAL.findBySecretPath(projectId, currentEnvironment, currentSecretPath),
            folderDAL.findBySecretPath(projectId, sourceEnvironment, sourcePath)
          ]);
          const [currentSecrets, sourceSecrets] = await Promise.all([
            currentFolder
              ? fetchFolderSecretsWithImports({ folderId: currentFolder.id, userId: folderIdArgs.userId })
              : [],
            sourceFolder
              ? fetchFolderSecretsWithImports({ folderId: sourceFolder.id, userId: folderIdArgs.userId })
              : []
          ]);
          // source goes in first (lower priority). current overwrites (higher priority). record the origin of each key so the permission check can use the right env.
          const envMerged = new Map(
            sourceSecrets.map((s) => {
              keyOriginMap.set(s.key, { environment: sourceEnvironment, secretPath: sourcePath });
              return [s.key, s];
            })
          );
          currentSecrets.forEach((s) => {
            keyOriginMap.set(s.key, { environment: currentEnvironment, secretPath: currentSecretPath });
            envMerged.set(s.key, s);
          });
          return [...envMerged.values()];
        }
      },
      decryptSecretValue,
      // for local references resolved through the virtual merged folder, check permission against the secret's actual origin env — not the current env.
      // without this, a user with broad current-env access could bypass source-env access controls on keys that fall through from the source when the current env has no override.
      canExpandValue: (environment, secretPath, secretKey, secretTagSlugs) => {
        if (environment === currentEnvironment && secretPath === currentSecretPath) {
          const origin = keyOriginMap.get(secretKey);
          if (origin) return canExpandValue(origin.environment, origin.secretPath, secretKey, secretTagSlugs);
          return false;
        }
        return canExpandValue(environment, secretPath, secretKey, secretTagSlugs);
      },
      userId,
      onSecretExpanded,
      abortSignal
    });

    relativeImportExpanders.set(expanderKey, expander);
    return expander;
  };

  const expandImportedSecretReferences = (inputSecret: {
    value?: string;
    skipMultilineEncoding?: boolean | null;
    secretPath: string;
    environment: string;
    secretKey: string;
  }) => {
    const { expandSecretReferences: relativeExpand } = getRelativeExpander(
      inputSecret.environment,
      inputSecret.secretPath
    );
    return relativeExpand({ ...inputSecret, environment: currentEnvironment, secretPath: currentSecretPath });
  };

  return { expandImportedSecretReferences };
};

// moves a batch of secrets from one folder to another inside the caller-supplied transaction.
// performs the two-step move (create/update at destination, then delete at source) plus reference
// updates, but does NOT snapshot/sync/invalidate the cache — the caller runs those after the tx
// commits.
export const fnSecretMove = async (dto: TFnSecretMove): Promise<TFnSecretMoveResult> => {
  const {
    projectId,
    sourceEnvironment,
    sourceSecretPath,
    destinationEnvironment,
    destinationSecretPath,
    secretIds,
    shouldOverwrite,
    actor,
    actorId,
    actorOrgId,
    permission,
    tx,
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
  } = dto;

  const sourceFolder = await folderDAL.findBySecretPath(projectId, sourceEnvironment, sourceSecretPath, tx);
  if (!sourceFolder) {
    throw new NotFoundError({
      message: `Source folder with path '${sourceSecretPath}' in environment with slug '${sourceEnvironment}' not found`
    });
  }

  const destinationFolder = await folderDAL.findBySecretPath(
    projectId,
    destinationEnvironment,
    destinationSecretPath,
    tx
  );

  if (!destinationFolder) {
    throw new NotFoundError({
      message: `Destination folder with path '${destinationSecretPath}' in environment with slug '${destinationEnvironment}' not found`
    });
  }

  const sourceSecrets = await secretDAL.find(
    {
      type: SecretType.Shared,
      folderId: sourceFolder.id,
      $in: {
        [`${TableName.SecretV2}.id` as "id"]: secretIds
      }
    },
    { tx }
  );

  if (sourceSecrets.length !== secretIds.length) {
    throw new NotFoundError({
      message: `One or more secrets not found in source folder with path '${sourceSecretPath}' and environment slug '${sourceEnvironment}'`
    });
  }
  const sourceActions = [
    ProjectPermissionSecretActions.Delete,
    ProjectPermissionSecretActions.ReadValue,
    ProjectPermissionSecretActions.DescribeSecret
  ] as const;
  const destinationActions = [ProjectPermissionSecretActions.Create, ProjectPermissionSecretActions.Edit] as const;

  sourceSecrets.forEach((secret) => {
    if (secret.isRotatedSecret) {
      throw new BadRequestError({ message: `Cannot move rotated secret: ${secret.key}` });
    }
    if (secret.isHoneyTokenSecret) {
      throw new BadRequestError({ message: `Cannot move honey token secret: ${secret.key}` });
    }

    const secretFields = {
      environment: sourceEnvironment,
      secretPath: sourceSecretPath,
      secretName: secret.key,
      secretTags: secret.tags.map((el) => el.slug)
    };
    for (const sourceAction of sourceActions) {
      if (
        sourceAction === ProjectPermissionSecretActions.DescribeSecret ||
        sourceAction === ProjectPermissionSecretActions.ReadValue
      ) {
        SecretReadAccess.assert(permission, sourceAction, secretFields);
      } else {
        permission.assert({ action: sourceAction, subject: ProjectPermissionSub.Secrets, fields: secretFields });
      }
    }
  });

  const { secretManager, blindIndexer } = await prepareSecretWriteCiphers({
    kmsDataKeyService,
    projectId,
    orgId: actorOrgId,
    tx
  });
  const { encryptor: secretManagerEncryptor, decryptor: secretManagerDecryptor } = secretManager;
  const decryptedSourceSecrets = sourceSecrets.map((secret) => ({
    ...secret,
    value: secret.encryptedValue
      ? secretManagerDecryptor({ cipherTextBlob: secret.encryptedValue }).toString()
      : undefined
  }));

  // Looked up before the destination is written, because how the reminders' alerts are carried over
  // depends on whether the source keeps its secrets.
  const sourceFolderPolicy = await secretChangePolicyService.getSecretApprovalPolicy(
    projectId,
    sourceFolder.environment.slug,
    sourceFolder.path
  );

  let isSourceUpdated = false;
  let isDestinationUpdated = false;

  // Moving secrets is a two-step process.
  // First step is to create/update the secret in the destination:
  const destinationSecretsFromDB = await secretDAL.find(
    {
      folderId: destinationFolder.id
    },
    { tx }
  );

  const decryptedDestinationSecrets = destinationSecretsFromDB.map((secret) => {
    return {
      ...secret,
      value: secret.encryptedValue
        ? secretManagerDecryptor({ cipherTextBlob: secret.encryptedValue }).toString()
        : undefined
    };
  });

  const destinationSecretsGroupedByKey = groupBy(decryptedDestinationSecrets, (i) => i.key);

  const sourceKeys = decryptedSourceSecrets.map((s) => s.key);

  const conflictingRotationSecretKeys = sourceKeys.filter(
    (key) => destinationSecretsGroupedByKey[key]?.[0]?.isRotatedSecret
  );
  if (conflictingRotationSecretKeys.length > 0) {
    throw new BadRequestError({
      message: `Cannot move secrets to '${destinationFolder.path}' because the following keys are managed by a secret rotation at the destination: ${conflictingRotationSecretKeys.join(", ")}`
    });
  }

  const conflictingHoneyTokenSecretKeys = sourceKeys.filter(
    (key) => destinationSecretsGroupedByKey[key]?.[0]?.isHoneyTokenSecret
  );
  if (conflictingHoneyTokenSecretKeys.length > 0) {
    throw new BadRequestError({
      message: `Cannot move secrets to '${destinationFolder.path}' because the following keys are managed by a honey token at the destination: ${conflictingHoneyTokenSecretKeys.join(", ")}`
    });
  }

  const locallyCreatedSecrets = decryptedSourceSecrets
    .filter(({ key }) => !destinationSecretsGroupedByKey[key]?.[0])
    .map((el) => ({ ...el, operation: SecretOperations.Create }));

  const locallyUpdatedSecrets = decryptedSourceSecrets
    .filter(
      ({ key, value }) =>
        destinationSecretsGroupedByKey[key]?.[0] && destinationSecretsGroupedByKey[key]?.[0]?.value !== value
    )
    .map((el) => ({ ...el, operation: SecretOperations.Update }));

  if (locallyUpdatedSecrets.length > 0 && !shouldOverwrite) {
    const existingKeys = locallyUpdatedSecrets.map((s) => s.key);

    throw new BadRequestError({
      message: `Failed to move secrets. The following secrets already exist in the destination: ${existingKeys.join(
        ","
      )}`
    });
  }

  const isEmpty = locallyCreatedSecrets.length + locallyUpdatedSecrets.length === 0;

  if (isEmpty) {
    throw new BadRequestError({
      message: "Selected secrets already exist in the destination."
    });
  }

  const secretsToApplyAtDestination = locallyCreatedSecrets.concat(locallyUpdatedSecrets);

  for (const secret of secretsToApplyAtDestination) {
    for (const destinationAction of destinationActions) {
      permission.assert({
        action: destinationAction,
        subject: ProjectPermissionSub.Secrets,
        fields: {
          environment: destinationEnvironment,
          secretPath: destinationFolder.path,
          secretName: secret.key,
          secretTags: secret.tags.map((el) => el.slug)
        }
      });
    }
  }

  // validate the moved secrets against the destination's validation rules before writing anything, whether the
  // move is applied directly or through a change request. the source secrets still exist at this point, so they
  // are excluded from the duplicate check; otherwise each moved secret would be reported as a duplicate of itself.
  try {
    await secretValidationRuleService.validateSecrets(
      {
        projectId,
        environment: destinationEnvironment,
        envId: destinationFolder.envId,
        secretPath: destinationFolder.path,
        secrets: secretsToApplyAtDestination.map((secret) => ({
          key: secret.key,
          // empty values are stored without an encrypted value, so treat a missing value as an empty string
          value: secret.value ?? "",
          secretId: destinationSecretsGroupedByKey[secret.key]?.[0]?.id
        })),
        excludedSecretIds: secretsToApplyAtDestination.map((secret) => secret.id)
      },
      tx
    );
  } catch (error) {
    if (!(error instanceof SecretValidationError)) throw error;

    // Which secret already holds a duplicated value is only named to a writer who may read there, so the
    // message is resolved against their permission rather than formatted inside validation.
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

  const destinationFolderPolicy = await secretChangePolicyService.getSecretApprovalPolicy(
    projectId,
    destinationFolder.environment.slug,
    destinationFolder.path,
    tx
  );

  let destinationSecretIdByKey: Record<string, string | undefined> = {};
  let finishDestinationFolderSizeCheck: (() => Promise<void>) | undefined;

  if (shouldApplyPolicy(destinationFolderPolicy, actor)) {
    // if secret approval policy exists for destination, we create the secret approval request
    const localSecretsIds = decryptedDestinationSecrets.map(({ id }) => id);
    const latestSecretVersions = await secretVersionDAL.findLatestVersionMany(
      destinationFolder.id,
      localSecretsIds,
      tx
    );

    const commits = secretsToApplyAtDestination.map((doc) => {
      const { operation } = doc;
      const localSecret = destinationSecretsGroupedByKey[doc.key]?.[0];

      return {
        ...(operation === SecretOperations.Create
          ? {
              internalMetadata: {
                type: InternalMetadataType.MoveSecret,
                payload: {
                  source: {
                    secretPath: sourceSecretPath,
                    environment: sourceEnvironment
                  }
                }
              } as TInternalMetadata
            }
          : {}),
        op: operation,
        metadata: doc.metadata,
        key: doc.key,
        encryptedValue: doc.encryptedValue,
        encryptedComment: doc.encryptedComment,
        skipMultilineEncoding: doc.skipMultilineEncoding,
        tagIds: doc.tags.map((tag) => tag.id),
        // except create operation other two needs the secret id and version id
        ...(operation !== SecretOperations.Create
          ? { secretId: localSecret.id, secretVersion: latestSecretVersions[localSecret.id].id }
          : {})
      };
    });
    await secretChangeRequestService.createSecretApprovalRequestV2Bridge(
      { policy: destinationFolderPolicy, folderId: destinationFolder.id, actor, actorId, commits },
      tx
    );
  } else {
    // apply changes directly
    finishDestinationFolderSizeCheck = await startDeferredFolderSizeCheck(
      () => secretDAL.sumSecretBytesInFolder(destinationFolder.id, tx),
      { projectId, environment: destinationEnvironment, secretPath: destinationFolder.path }
    );
    let createdSecrets: { id: string; key: string }[] = [];

    if (locallyCreatedSecrets.length) {
      const inputSecretsForCreate = await Promise.all(
        locallyCreatedSecrets.map(async (doc) => ({
          type: doc.type,
          metadata: doc.metadata,
          key: doc.key,
          encryptedValue: doc.encryptedValue,
          encryptedComment: doc.encryptedComment,
          skipMultilineEncoding: doc.skipMultilineEncoding,
          reminderNote: doc.reminderNote,
          reminderRepeatDays: doc.reminderRepeatDays,
          secretMetadata: doc.secretMetadata?.map(({ key, value, encryptedValue }) => ({
            key,
            value: value || undefined,
            encryptedValue: encryptedValue || undefined
          })) as { key: string; value?: string; encryptedValue?: Buffer }[] | undefined,
          references: doc.value ? getAllSecretReferences(doc.value).nestedReferences : [],
          tagIds: doc.tags.map((tag) => tag.id),
          blindIndexes: await (doc.value ? blindIndexer.generateBlindIndexes(Buffer.from(doc.value)) : null)
        }))
      );

      createdSecrets = await fnSecretBulkInsert({
        folderId: destinationFolder.id,
        eventEmitter,
        eventScope: { projectId, environment: destinationEnvironment, secretPath: destinationFolder.path },
        orgId: actorOrgId,
        secretVersionDAL,
        secretDAL,
        tx,
        secretTagDAL,
        resourceMetadataDAL,
        folderCommitService,
        secretVersionTagDAL,
        actor: {
          type: actor,
          actorId
        },
        inputSecrets: inputSecretsForCreate,
        deferFolderSizeCheck: true
      });
    }
    if (locallyUpdatedSecrets.length) {
      const inputSecretsForUpdate = await Promise.all(
        locallyUpdatedSecrets.map(async (doc) => ({
          filter: {
            folderId: destinationFolder.id,
            id: destinationSecretsGroupedByKey[doc.key][0].id
          },
          data: {
            metadata: doc.metadata,
            key: doc.key,
            encryptedComment: doc.encryptedComment,
            skipMultilineEncoding: doc.skipMultilineEncoding,
            secretMetadata: doc.secretMetadata?.map(({ key, value, encryptedValue }) => ({
              key,
              value,
              encryptedValue
            })) as { key: string; value?: string; encryptedValue?: Buffer }[] | undefined,
            tags: doc.tags.map((tag) => tag.id),
            ...(doc.encryptedValue
              ? {
                  encryptedValue: doc.encryptedValue,
                  references: doc.value ? getAllSecretReferences(doc.value).nestedReferences : [],
                  blindIndexes: await (doc.value ? blindIndexer.generateBlindIndexes(Buffer.from(doc.value)) : null)
                }
              : {
                  encryptedValue: undefined,
                  references: undefined
                })
          }
        }))
      );

      await fnSecretBulkUpdate({
        folderId: destinationFolder.id,
        eventEmitter,
        eventScope: { projectId, environment: destinationEnvironment, secretPath: destinationFolder.path },
        orgId: actorOrgId,
        resourceMetadataDAL,
        folderCommitService,
        secretVersionDAL,
        secretDAL,
        tx,
        secretTagDAL,
        secretVersionTagDAL,
        actor: {
          type: actor,
          actorId
        },
        inputSecrets: inputSecretsForUpdate,
        deferFolderSizeCheck: true
      });
    }

    const createdSecretsGroupedByKey = groupBy(createdSecrets, (s) => s.key);
    destinationSecretIdByKey = Object.fromEntries(
      decryptedSourceSecrets.map((s) => {
        // for created secrets, use the newly created ID
        if (createdSecretsGroupedByKey[s.key]?.[0]) {
          return [s.key, createdSecretsGroupedByKey[s.key][0].id];
        }
        return [s.key, destinationSecretsGroupedByKey[s.key]?.[0]?.id];
      })
    );

    // Each moved secret is recreated under a new id and takes its reminder with it. A source held by an
    // approval policy keeps its secrets, and their reminders, until the request merges, so those are copied.
    const reminderMoves = decryptedSourceSecrets
      .map((s) => ({ fromSecretId: s.id, toSecretId: destinationSecretIdByKey[s.key] }))
      .filter((move): move is TReminderMove => Boolean(move.toSecretId));
    if (shouldApplyPolicy(sourceFolderPolicy, actor)) {
      await reminderService.copyReminders(reminderMoves, tx);
    } else {
      await reminderService.moveReminders(reminderMoves, tx);
    }

    isDestinationUpdated = true;
  }

  // The move takes its secrets out of the source folder before it rewrites the references left there, so the source is
  // checked by its size after both, and a move out of a folder already over the cap is not refused for shrinking it.
  // A source held by a change policy keeps the moved secrets until the request merges, so they are left out of its
  // size: the references are rewritten now, and the folder is judged by what it holds once the merge deletes them.
  const pendingSourceDeletionBytes = shouldApplyPolicy(sourceFolderPolicy, actor)
    ? sourceSecrets.reduce((total, secret) => total + secretFolderBytes(secret), 0)
    : 0;
  const finishSourceFolderSizeCheck = await startDeferredFolderSizeCheck(
    async () => {
      const bytes = await secretDAL.sumSecretBytesInFolder(sourceFolder.id, tx);
      return { ...bytes, shared: bytes.shared - pendingSourceDeletionBytes };
    },
    { projectId, environment: sourceEnvironment, secretPath: sourceFolder.path }
  );
  const referenceRewrites = new Map<string, TRewrittenSecret>();
  const referenceSyncs: Parameters<TSecretQueueFactory["syncSecrets"]>[0][] = [];

  // Next step is to delete the secrets from the source folder:
  const sourceSecretsGroupByKey = groupBy(sourceSecrets, (i) => i.key);
  const locallyDeletedSecrets = decryptedSourceSecrets.map((el) => ({ ...el, operation: SecretOperations.Delete }));

  if (shouldApplyPolicy(sourceFolderPolicy, actor)) {
    // if secret approval policy exists for source, we create the secret approval request
    const localSecretsIds = decryptedSourceSecrets.map(({ id }) => id);
    const latestSecretVersions = await secretVersionDAL.findLatestVersionMany(sourceFolder.id, localSecretsIds, tx);

    const commits = locallyDeletedSecrets.map((doc) => {
      const { operation } = doc;
      const localSecret = sourceSecretsGroupByKey[doc.key]?.[0];

      return {
        op: operation,
        metadata: doc.metadata,
        key: doc.key,
        encryptedComment: doc.encryptedComment,
        encryptedValue: doc.encryptedValue,
        skipMultilineEncoding: doc.skipMultilineEncoding,
        secretId: localSecret.id,
        secretVersion: latestSecretVersions[localSecret.id].id
      };
    });

    await secretChangeRequestService.createSecretApprovalRequestV2Bridge(
      { policy: sourceFolderPolicy, folderId: sourceFolder.id, actor, actorId, commits },
      tx
    );
  } else {
    // if no secret approval policy is present, we delete directly.
    await secretDAL.delete(
      {
        $in: {
          id: locallyDeletedSecrets.map(({ id }) => id)
        },
        folderId: sourceFolder.id
      },
      tx
    );
    await emitSecretsModified(
      eventEmitter,
      {
        projectId,
        environment: sourceEnvironment,
        secretPath: sourceFolder.path,
        modificationType: EventModificationType.Deleted
      },
      locallyDeletedSecrets,
      tx
    );

    isSourceUpdated = true;
  }

  // update references to the moved secrets whenever the destination was updated directly.
  // this ensures references are updated regardless of whether the source has an approval policy.
  // the secrets now exist at the destination, so references should point there.
  if (isDestinationUpdated) {
    for await (const secret of decryptedSourceSecrets) {
      const destinationSecretId = destinationSecretIdByKey[secret.key];
      if (!destinationSecretId) {
        // eslint-disable-next-line no-continue
        continue;
      }

      await fnUpdateMovedSecretReferences({
        orgId: actorOrgId,
        projectId,
        sourceEnvironment,
        sourceSecretPath,
        sourceFolderId: sourceFolder.id,
        destinationEnvironment,
        destinationSecretPath,
        destinationFolderId: destinationFolder.id,
        secretKey: secret.key,
        secretId: destinationSecretId,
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
  }

  await assertRewrittenSecretsWithinSizeLimits({
    rewrites: referenceRewrites.values(),
    deferredFolderIds: [sourceFolder.id, ...(finishDestinationFolderSizeCheck ? [destinationFolder.id] : [])],
    sumSecretBytesInFolder: (rewrittenFolderId) => secretDAL.sumSecretBytesInFolder(rewrittenFolderId, tx)
  });
  await finishSourceFolderSizeCheck();
  if (finishDestinationFolderSizeCheck) await finishDestinationFolderSizeCheck();

  return {
    isSourceUpdated,
    isDestinationUpdated,
    sourceFolder,
    destinationFolder,
    referenceSyncs
  };
};

// performs the move within a caller-supplied transaction and returns the result without side effects.
// external callers (e.g. folder move) use this to run several moves inside one transaction, then call
// dispatchSecretMoveSideEffects + invalidateSecretCacheByProjectId afterwards.
export const fnSecretMoveInTransaction = async (dto: TFnSecretMoveInTransaction): Promise<TFnSecretMoveResult> => {
  const { actor, secretsPermissionService, ...fnSecretMoveDTO } = dto;

  const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: dto.projectId });

  return fnSecretMove({
    ...fnSecretMoveDTO,
    actor: actor.principal.type,
    actorId: actor.principal.id,
    actorOrgId: actor.org.id,
    permission
  });
};
