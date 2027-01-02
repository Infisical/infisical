import { Knex } from "knex";
import { z } from "zod";

import { SecretType, TSecretFolders, TSecretsV2, TSecretsV2Insert, TSecretsV2Update } from "@app/db/schemas";
import { TCipherPair, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { ProjectPermission, ProjectPermissionSecretActions } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { TSecretChangePolicyServiceFactory } from "@app/ee/services/secret-change-policy/secret-change-policy-service";
import { TSecretChangeRequestServiceFactory } from "@app/ee/services/secret-change-request/secret-change-request-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { TConcurrencySlot } from "@app/lib/concurrency/concurrency-limiter";
import { getConfig } from "@app/lib/config/env";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { OrderByDirection, TActorInput } from "@app/lib/types";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";
import { TSecretTagDALFactory } from "@app/services/secret-tag/secret-tag-dal";
import { TSecretQueueFactory } from "@app/services/secret/secret-queue";
import {
  PersonalOverridesBehavior,
  SecretImportReferencesBehavior,
  type SecretsOrderBy,
  SecretSortField
} from "@app/services/secret/secret-types";

import { TCommitResourceChangeDTO, TFolderCommitServiceFactory } from "../folder-commit/folder-commit-service";
import { TReminderServiceFactory } from "../reminder/reminder-types";
import { TResourceMetadataDALFactory } from "../resource-metadata/resource-metadata-dal";
import { ResourceMetadataWithEncryptionDTO } from "../resource-metadata/resource-metadata-schema";
import { TSecretValidationRuleServiceFactory } from "../secret-validation-rule/secret-validation-rule-service";
import { TSecretBlindIndexer, TSecretValueBlindIndexes } from "./secret-blind-index-fns";
import { TSecretEventScope } from "./secret-events";
import { TSecretV2BridgeDALFactory } from "./secret-v2-bridge-dal";
import { TSecretVersionV2DALFactory } from "./secret-version-dal";
import { TSecretVersionV2TagDALFactory } from "./secret-version-tag-dal";

type TPartialSecret = Pick<TSecretsV2, "id" | "reminderRepeatDays" | "reminderNote">;

type TPartialInputSecret = Pick<TSecretsV2, "type" | "reminderNote" | "reminderRepeatDays" | "id">;

export type TSecretReferenceDTO = {
  environment: string;
  secretPath: string;
  secretKey: string;
};

export const limitSecretBatchSize = <T extends z.ZodTypeAny>(secrets: z.ZodArray<T>) => {
  const max = getConfig().MAX_SECRETS_PER_BATCH_REQUEST;
  if (!max) return secrets;

  return secrets
    .max(max, `A batch request can include at most ${max} secrets. Split the secrets into multiple requests.`)
    .describe(`At most ${max} secrets per request.`);
};

export enum SecretUpdateMode {
  Ignore = "ignore",
  Upsert = "upsert",
  FailOnNotFound = "failOnNotFound"
}

export type TGetSecretsDTO = {
  expandSecretReferences?: boolean;
  personalOverridesBehavior: PersonalOverridesBehavior;
  secretImportReferencesBehavior: SecretImportReferencesBehavior;
  expandPersonalOverrides?: boolean;
  path: string;
  environment: string;
  includeImports?: boolean;
  recursive?: boolean;
  tagSlugs?: string[];
  viewSecretValue: boolean;
  throwOnMissingReadValuePermission?: boolean;
  metadataFilter?: {
    key?: string;
    value?: string;
  }[];
  orderBy?: SecretsOrderBy;
  orderDirection?: OrderByDirection;
  offset?: number;
  limit?: number;
  search?: string;
  keys?: string[];
  excludeRotatedSecrets?: boolean;
  ifNoneMatch?: string;
  abortSignal?: AbortSignal;
  // Called with each secret in the project a reference resolved to, a personal override included.
  onSecretReferenced?: (secretId: string) => void;
  secretReadSlot?: TConcurrencySlot;
  projectId: string;
} & TActorInput;

export type TGetSecretsMissingReadValuePermissionDTO = Omit<
  TGetSecretsDTO,
  "viewSecretValue" | "recursive" | "expandSecretReferences"
>;

export type TGetASecretDTO = {
  secretName: string;
  path: string;
  environment: string;
  expandSecretReferences?: boolean;
  expandPersonalOverrides?: boolean;
  type: "shared" | "personal";
  includeImports?: boolean;
  version?: number;
  projectId: string;
  viewSecretValue: boolean;
  // Called with each secret in the project a reference resolved to, a personal override included.
  onSecretReferenced?: (secretId: string) => void;
  secretReadSlot?: TConcurrencySlot;
} & TActorInput;

export type TCreateSecretDTO = { projectId: string } & TActorInput & {
    secretName: string;
    secretPath: string;
    environment: string;
    secretValue: string;
    type: SecretType;
    tagIds?: string[];
    secretComment?: string;
    skipMultilineEncoding?: boolean | null;
    secretReminderRepeatDays?: number | null;
    secretReminderNote?: string | null;
    secretMetadata?: ResourceMetadataWithEncryptionDTO;
  };

export type TUpdateSecretDTO = { projectId: string } & TActorInput & {
    secretPath: string;
    environment: string;
    secretName: string;
    secretValue?: string;
    newSecretName?: string;
    secretComment?: string;
    type: SecretType;
    tagIds?: string[];
    skipMultilineEncoding?: boolean | null;
    secretReminderRepeatDays?: number | null;
    secretReminderNote?: string | null;
    secretReminderRecipients?: string[] | null;
    metadata?: {
      source?: string;
    };
    secretMetadata?: ResourceMetadataWithEncryptionDTO;
  };

export type TDeleteSecretDTO = { projectId: string } & TActorInput & {
    secretPath: string;
    environment: string;
    secretName: string;
    type: SecretType;
  };

export type TCreateManySecretDTO = TActorInput & {
  secretPath: string;
  projectId: string;
  environment: string;
  folder?: Pick<TSecretFolders, "id" | "envId"> & { environment: { slug: string; name: string } };
  secrets: {
    secretKey: string;
    secretValue: string;
    secretComment?: string;
    skipMultilineEncoding?: boolean | null;
    tagIds?: string[];
    secretMetadata?: ResourceMetadataWithEncryptionDTO;
    metadata?: {
      source?: string;
    };
  }[];
};

export type TUpdateManySecretDTO = TActorInput & {
  secretPath: string;
  projectId: string;
  environment: string;
  mode: SecretUpdateMode;
  secrets: {
    secretKey: string;
    newSecretName?: string;
    secretValue?: string;
    secretComment?: string;
    skipMultilineEncoding?: boolean | null;
    tagIds?: string[];
    secretReminderRepeatDays?: number | null;
    secretReminderNote?: string | null;
    secretMetadata?: ResourceMetadataWithEncryptionDTO;
    secretPath?: string;
  }[];
};

export type TDeleteManySecretDTO = TActorInput & {
  secretPath: string;
  projectId: string;
  environment: string;
  secrets: {
    secretKey: string;
    type?: SecretType;
  }[];
};

export type TGetSecretVersionsDTO = TActorInput & {
  limit?: number;
  offset?: number;
  secretId: string;
  secretVersions?: string[];
};

export type TSecretReference = { environment: string; secretPath: string; secretKey: string };

export type TFnSecretBulkInsert = {
  folderId: string;
  orgId: string;
  tx?: Knex;
  // Only for values a provider generated after it already changed the credential (secret rotation): refusing them
  // for folder size would leave the provider and the stored secret out of sync with nothing to undo it, so the folder
  // limit is skipped and the value limit never goes below PROVIDER_GENERATED_VALUE_MIN_LIMIT_BYTES.
  providerGeneratedValues?: boolean;
  // Set by an operation that applies several writes to one folder in one transaction (inserts before the deletes that
  // make room for them): it checks the folder size itself once all of them ran, see startDeferredFolderSizeCheck.
  deferFolderSizeCheck?: boolean;
  // Only for secret replication, whose values are copies of secrets already stored in their own folders and checked
  // there. A replica holds a folder plus everything it imports, so it can pass the folder limit while every source is
  // within it, and refusing a sync would also roll back its deletes and updates, leaving a secret deleted or rotated
  // at the source readable through the replica. Skips the value and the folder limit.
  replicatedValues?: boolean;
  commitChanges?: TCommitResourceChangeDTO[];
  inputSecrets: Array<
    Omit<TSecretsV2Insert, "folderId" | "metadata" | "secretValueBlindIndex" | "secretValueOrgBlindIndex"> & {
      tagIds?: string[];
      references: TSecretReference[];
      secretMetadata?: { key: string; value?: string | null; encryptedValue?: Buffer | null }[];
      parentSecretVersionId?: string;
      blindIndexes: TSecretValueBlindIndexes | null;
    }
  >;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "insertMany">;
  secretDAL: Pick<
    TSecretV2BridgeDALFactory,
    "insertMany" | "upsertSecretReferences" | "find" | "sumSecretBytesInFolder"
  >;
  secretVersionDAL: Pick<TSecretVersionV2DALFactory, "insertMany">;
  secretTagDAL: Pick<TSecretTagDALFactory, "saveTagsToSecretV2" | "find">;
  secretVersionTagDAL: Pick<TSecretVersionV2TagDALFactory, "insertMany">;
  folderCommitService: Pick<TFolderCommitServiceFactory, "createCommit">;
  eventEmitter: TEventEmitter;
  eventScope: TSecretEventScope;
  actor?: {
    type: string;
    actorId?: string;
  };
};

type TRequireReferenceIfValue =
  | (Omit<TSecretsV2Update, "encryptedValue" | "metadata" | "secretValueBlindIndex" | "secretValueOrgBlindIndex"> & {
      encryptedValue: Buffer | null;
      references: TSecretReference[];
      blindIndexes: TSecretValueBlindIndexes | null;
    })
  | (Omit<TSecretsV2Update, "encryptedValue" | "metadata" | "secretValueBlindIndex" | "secretValueOrgBlindIndex"> & {
      encryptedValue?: never;
      references?: never;
      blindIndexes?: never;
    });

export type TFnSecretBulkUpdate = {
  folderId: string;
  orgId: string;
  inputSecrets: {
    filter: Partial<TSecretsV2>;
    data: TRequireReferenceIfValue & {
      tags?: string[];
      secretMetadata?: { key: string; value?: string | null; encryptedValue?: Buffer | null }[];
      parentSecretVersionId?: string;
    };
  }[];
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "insertMany" | "delete">;
  secretDAL: Pick<
    TSecretV2BridgeDALFactory,
    "bulkUpdate" | "upsertSecretReferences" | "find" | "sumSecretBytesInFolder"
  > &
    Partial<Pick<TSecretV2BridgeDALFactory, "bulkUpdateById">>;
  secretVersionDAL: Pick<TSecretVersionV2DALFactory, "insertMany">;
  secretTagDAL: Pick<TSecretTagDALFactory, "saveTagsToSecretV2" | "deleteTagsToSecretV2" | "find">;
  secretVersionTagDAL: Pick<TSecretVersionV2TagDALFactory, "insertMany">;
  folderCommitService: Pick<TFolderCommitServiceFactory, "createCommit">;
  eventEmitter: TEventEmitter;
  eventScope: TSecretEventScope;
  actor?: {
    type: string;
    actorId?: string;
  };
  // Required because the folder size check runs after the update and relies on the rollback to undo it.
  tx: Knex;
  commitChanges?: TCommitResourceChangeDTO[];
  // Only for values a provider generated after it already changed the credential (secret rotation): refusing them
  // for folder size would leave the provider and the stored secret out of sync with nothing to undo it, so the folder
  // limit is skipped and the value limit never goes below PROVIDER_GENERATED_VALUE_MIN_LIMIT_BYTES.
  providerGeneratedValues?: boolean;
  // Set by an operation that applies several writes to one folder in one transaction (inserts before the deletes that
  // make room for them): it checks the folder size itself once all of them ran, see startDeferredFolderSizeCheck.
  deferFolderSizeCheck?: boolean;
  // Only for secret replication, whose values are copies of secrets already stored in their own folders and checked
  // there. A replica holds a folder plus everything it imports, so it can pass the folder limit while every source is
  // within it, and refusing a sync would also roll back its deletes and updates, leaving a secret deleted or rotated
  // at the source readable through the replica. Skips the value and the folder limit.
  replicatedValues?: boolean;
};

export type TFnSecretBulkDelete = {
  folderId: string;
  projectId: string;
  inputSecrets: Array<{ type: SecretType; secretKey: string }>;
  actorId: string;
  actorType?: string;
  tx?: Knex;
  commitChanges?: TCommitResourceChangeDTO[];
  secretDAL: Pick<TSecretV2BridgeDALFactory, "deleteMany">;
  secretQueueService: {
    removeSecretReminder: (data: TRemoveSecretReminderDTO, tx?: Knex) => Promise<void>;
  };
  folderCommitService: Pick<TFolderCommitServiceFactory, "createCommit">;
  eventEmitter: TEventEmitter;
  eventScope: TSecretEventScope;
  secretVersionDAL: Pick<TSecretVersionV2DALFactory, "findLatestVersionMany">;
};

// a source/destination folder resolved by folderDAL.findBySecretPath (carries id, path and environment)
export type TMoveSecretResolvedFolder = NonNullable<Awaited<ReturnType<TSecretFolderDALFactory["findBySecretPath"]>>>;

export type TSecretWriteCiphers = {
  secretManager: TCipherPair;
  blindIndexer: TSecretBlindIndexer;
};

// performs the two-step move (create/update at destination + delete at source) inside the caller-supplied
// transaction. does no snapshot/sync/cache-invalidation — the caller runs those after the tx commits.
export type TFnSecretMove = {
  projectId: string;
  sourceEnvironment: string;
  sourceSecretPath: string;
  destinationEnvironment: string;
  destinationSecretPath: string;
  secretIds: string[];
  shouldOverwrite: boolean;
  actor: ActorType;
  actorId: string;
  actorOrgId: string;
  permission: ProjectPermission;
  tx: Knex;
  kmsDataKeyService: TKmsDataKeyService;
  folderDAL: Pick<TSecretFolderDALFactory, "findBySecretPath" | "findSecretPathByFolderIds">;
  secretDAL: Pick<
    TSecretV2BridgeDALFactory,
    | "find"
    | "findOne"
    | "delete"
    | "insertMany"
    | "bulkUpdate"
    | "bulkUpdateById"
    | "upsertSecretReferences"
    | "sumSecretBytesInFolder"
    | "updateById"
    | "findReferencedSecretReferencesBySecretKey"
    | "updateSecretReferenceEnvAndPath"
  >;
  secretVersionDAL: Pick<TSecretVersionV2DALFactory, "insertMany" | "findLatestVersionMany">;
  secretTagDAL: Pick<TSecretTagDALFactory, "saveTagsToSecretV2" | "deleteTagsToSecretV2" | "find">;
  secretVersionTagDAL: Pick<TSecretVersionV2TagDALFactory, "insertMany">;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "insertMany" | "delete">;
  folderCommitService: Pick<TFolderCommitServiceFactory, "createCommit">;
  eventEmitter: TEventEmitter;
  secretChangePolicyService: Pick<TSecretChangePolicyServiceFactory, "getSecretApprovalPolicy">;
  secretChangeRequestService: Pick<TSecretChangeRequestServiceFactory, "createSecretApprovalRequestV2Bridge">;
  secretQueueService: Pick<TSecretQueueFactory, "syncSecrets">;
  reminderService: Pick<TReminderServiceFactory, "moveReminders" | "copyReminders">;
  secretValidationRuleService: Pick<TSecretValidationRuleServiceFactory, "validateSecrets">;
};

export type TFnSecretMoveResult = {
  isSourceUpdated: boolean;
  isDestinationUpdated: boolean;
  sourceFolder: TMoveSecretResolvedFolder;
  destinationFolder: TMoveSecretResolvedFolder;
  // Syncs for folders whose references the move rewrote, sent with the other side effects after commit.
  referenceSyncs: Parameters<TSecretQueueFactory["syncSecrets"]>[0][];
};

export type TFnSecretMoveInTransaction = Omit<TFnSecretMove, "permission" | "actor" | "actorId" | "actorOrgId"> &
  TActorInput & {
    secretsPermissionService: TSecretsPermissionService;
  };

// post-commit side effects for a single move: sync the affected source/destination folders.
export type TDispatchSecretMoveSideEffectsDTO = {
  projectId: string;
  orgId: string;
  actor: ActorType;
  actorId: string;
} & TFnSecretMoveResult;

export type TDispatchSecretCreateSideEffectsDTO = {
  projectId: string;
  orgId: string;
  actor: ActorType;
  actorId: string;
  environmentSlug: string;
  environmentName: string;
  secretPath: string;
  secretKeys: string[];
};

export type THandleReminderDTO = {
  newSecret: TPartialInputSecret;
  oldSecret: TPartialSecret;
  projectId: string;
};

export type TCreateSecretReminderDTO = {
  oldSecret: TPartialSecret;
  newSecret: TPartialSecret;
  projectId: string;
};

export type TRemoveSecretReminderDTO = {
  secretId: string;
  repeatDays?: number;
  projectId: string;
};

export type TBackFillSecretReferencesDTO = { projectId: string } & TActorInput;

export type TCreateManySecretsFnFactory = {
  projectDAL: TProjectDALFactory;
  secretDAL: TSecretV2BridgeDALFactory;
  secretVersionDAL: TSecretVersionV2DALFactory;
  secretTagDAL: TSecretTagDALFactory;
  secretVersionTagDAL: TSecretVersionV2TagDALFactory;
  folderDAL: TSecretFolderDALFactory;
};

export type TCreateManySecretsFn = {
  projectId: string;
  environment: string;
  path: string;
  secrets: {
    secretName: string;
    secretValue: string;
    type: SecretType;
    secretComment?: string;
    skipMultilineEncoding?: boolean | null;
    tags?: string[];
    metadata?: {
      source?: string;
    };
  }[];
  userId?: string; // only relevant for personal secret(s)
};

export type TUpdateManySecretsFnFactory = {
  projectDAL: TProjectDALFactory;
  secretDAL: TSecretV2BridgeDALFactory;
  secretVersionDAL: TSecretVersionV2DALFactory;
  secretTagDAL: TSecretTagDALFactory;
  secretVersionTagDAL: TSecretVersionV2TagDALFactory;
  folderDAL: TSecretFolderDALFactory;
};

export type TFindByFolderIdDALDTO = {
  folderId: string;
  userId?: string;
  tx?: Knex;
  projectId: string;
};

export type TUpdateManySecretsFn = {
  projectId: string;
  environment: string;
  path: string;
  secrets: {
    secretName: string;
    newSecretName?: string;
    secretValue: string;
    type: SecretType;
    secretComment?: string;
    skipMultilineEncoding?: boolean | null;
    secretReminderRepeatDays?: number | null;
    secretReminderNote?: string | null;
    tags?: string[];
    metadata?: {
      source?: string;
    };
  }[];
  userId?: string;
};

export enum SecretOperations {
  Create = "create",
  Update = "update",
  Delete = "delete"
}

export type TMoveSecretsDTO = {
  projectId: string;
  sourceEnvironment: string;
  sourceSecretPath: string;
  destinationEnvironment: string;
  destinationSecretPath: string;
  secretIds: string[];
  shouldOverwrite: boolean;
} & TActorInput;

export type TDuplicateSecretAttributes = {
  value?: boolean;
  comment?: boolean;
  tags?: boolean;
  metadata?: boolean;
  skipMultilineEncoding?: boolean;
};

export type TDuplicateSecretDTO = {
  projectId: string;
  sourceEnvironment: string;
  sourceSecretPath: string;
  destinationEnvironment: string;
  destinationSecretPath: string;
  secretIds: string[];
  shouldOverwrite: boolean;
  attributesToCopy: TDuplicateSecretAttributes;
} & TActorInput;

export type TAttachSecretTagsDTO = {
  projectId: string;
  secretName: string;
  tagSlugs: string[];
  environment: string;
  secretPath: string;
  type: SecretType;
} & TActorInput;

export type TGetSecretReferencesTreeDTO = {
  projectId: string;
  secretName: string;
  environment: string;
  secretPath: string;
} & TActorInput;

export type TGetSecretReferencesDTO = {
  projectId: string;
  secretName: string;
  environment: string;
  secretPath: string;
} & TActorInput;

export type TFindSecretsByFolderIdsFilter = {
  limit?: number;
  offset?: number;
  orderBy?: SecretsOrderBy | SecretSortField;
  orderDirection?: OrderByDirection;
  sortFolderIds?: string[];
  sortExcludedSecretIds?: string[];
  search?: string;
  tagSlugs?: string[];
  metadataFilter?: { key?: string; value?: string }[];
  includeTagsInSearch?: boolean;
  includeMetadataInSearch?: boolean;
  keys?: string[];
  excludeRotatedSecrets?: boolean;
};

export type TGetSecretsMultiEnvDTO = Pick<
  TGetSecretsDTO,
  "actor" | "path" | "projectId" | "search" | "tagSlugs" | "orderDirection" | "limit" | "offset"
> & {
  orderBy?: SecretSortField;
  sortEnvironment?: string;
  environments: string[];
  isInternal?: boolean;
};

export type TGetSecretKeyEnvironmentsDTO = Pick<
  TGetSecretsMultiEnvDTO,
  "actor" | "path" | "projectId" | "environments"
> & {
  secretKey: string;
};

export type TGetSecretsRawByFolderMappingsDTO = {
  projectId: string;
  folderMappings: { folderId: string; path: string; environment: string }[];
  userId: string;
  filters: TFindSecretsByFolderIdsFilter;
  filterByAction?: ProjectPermissionSecretActions.DescribeSecret | ProjectPermissionSecretActions.ReadValue;
};

export type TUpdateLinkedSecretReferencesDTO = {
  projectId: string;
  environment: string;
  secretPath: string;
  folderId: string;
  secretId: string;
  oldSecretKey: string;
  newSecretKey: string;
};
