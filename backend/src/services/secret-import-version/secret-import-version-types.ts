import { EventModificationType } from "@app/domains/platform/events/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { TEventEmitter } from "@app/lib/knex/event-emitter";

import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretImportDALFactory } from "../secret-import/secret-import-dal";
import { TSecretImportSecretsV2 } from "../secret-import/secret-import-fns";
import {
  TCreateSecretImportDTO,
  TDeleteSecretImportDTO,
  TUpdateSecretImportDTO
} from "../secret-import/secret-import-types";
import { TSecretVersionV2DALFactory } from "../secret-v2-bridge/secret-version-dal";
import { TSecretImportVersionDALFactory } from "./secret-import-version-dal";

export type TCreatePinnedSecretImportDTO = Omit<TCreateSecretImportDTO, "isReplication">;

export type TUpdatePinnedSecretImportDTO = TUpdateSecretImportDTO;

export type TDeletePinnedSecretImportDTO = TDeleteSecretImportDTO;

export type TPinnedImportSource = {
  environment: string;
  secretPath: string;
};

export type TFnEmitPinnedImportModified = {
  eventEmitter: TEventEmitter;
  secretImportId: string;
  projectId: string;
  environment: string;
  secretPath: string;
  modificationType: EventModificationType;
};

export type TFnAssertPinnedImportNotCyclic = {
  folderDAL: Pick<TSecretFolderDALFactory, "findBySecretPath">;
  secretImportDAL: Pick<TSecretImportDALFactory, "findOne">;
  projectId: string;
  destination: { environment: string; environmentId: string; secretPath: string };
  source: TPinnedImportSource;
};

export type TFnResolveSourcePins = {
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "findLatestSharedVersionsByFolderId">;
  secretImportVersionDAL: Pick<TSecretImportVersionDALFactory, "findPinsByImportFolderId">;
  sourceFolderId: string;
};

export type TFnPinSourceVersions = {
  folderDAL: Pick<TSecretFolderDALFactory, "findBySecretPath">;
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "findLatestSharedVersionsByFolderId">;
  secretImportVersionDAL: Pick<TSecretImportVersionDALFactory, "batchInsert" | "findPinsByImportFolderId">;
  projectId: string;
  secretImportId: string;
  source: TPinnedImportSource;
};

export type TPinnedImportSourcePath = { envId: string; secretPath: string };

export type TFnReconcilePinsOfImportsReadingPaths = {
  secretImportDAL: Pick<TSecretImportDALFactory, "findPinnedReadingPaths">;
  secretImportVersionDAL: Pick<
    TSecretImportVersionDALFactory,
    "findPinsByImportFolderId" | "upsertNewerPins" | "find" | "delete"
  >;
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "findLatestSharedVersionsByFolderId">;
  folderDAL: Pick<TSecretFolderDALFactory, "lockFoldersForUpdate" | "findByManySecretPath">;
  sourcePaths: TPinnedImportSourcePath[];
};

export type TFnReconcileImportPins = {
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "findLatestSharedVersionsByFolderId">;
  secretImportVersionDAL: Pick<
    TSecretImportVersionDALFactory,
    "findPinsByImportFolderId" | "upsertNewerPins" | "find" | "delete"
  >;
  secretImportId: string;
  sourceFolderId: string;
};

export type TReconcileImportPinsResult = {
  upsertedCount: number;
  deletedCount: number;
};

export type TFnHasPendingPinChanges = {
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "findLatestSharedVersionsByFolderId">;
  secretImportVersionDAL: Pick<TSecretImportVersionDALFactory, "findPinsByImportFolderId" | "find">;
  secretImportId: string;
  sourceFolderId: string;
};

export type TFnFindPinnedImportOrThrow = {
  secretImportDAL: Pick<TSecretImportDALFactory, "findOne">;
  folderId: string;
  id: string;
};

export type TPinnedSecretVersion = Awaited<
  ReturnType<TSecretImportVersionDALFactory["findPinnedVersionsByImportIds"]>
>[number];

export type TPinnedImportedSecret = TSecretImportSecretsV2["secrets"][number] & {
  secretPath: string;
  tags: { id: string; slug: string; name: string; color?: string | null }[];
};

export type TPinnedImportSecrets = TSecretImportSecretsV2 & { position: number };

export type TUnpinnedImport = Awaited<ReturnType<TSecretImportDALFactory["findByFolderIds"]>>[number];

export type TGetSecretsFromPinnedImportsDTO = {
  folderIds: string[];
  decryptor: (value?: Buffer | null) => string;
  viewSecretValue: boolean;
  hasSecretAccess: (environment: string, secretPath: string, secretName: string, secretTagSlugs: string[]) => boolean;
  importAccessScopeByFolderId?: Map<string, { environment: string; secretPath: string }>;
  abortSignal?: AbortSignal;
  onSecretsLoaded?: (loadedSecretCount: number) => void;
};

export type TFnResolvePinnedKeyWinners = {
  secretImportDAL: Pick<TSecretImportDALFactory, "findPinnedByFolderIds">;
  secretImportVersionDAL: Pick<TSecretImportVersionDALFactory, "find">;
  folderDAL: Pick<TSecretFolderDALFactory, "findByManySecretPath">;
  sourceFolderId?: string;
  versions: TPinnedSecretVersion[];
};

export type TFnToPinnedImportedSecret = {
  version: TPinnedSecretVersion;
  decryptor: (value?: Buffer | null) => string;
  viewSecretValue: boolean;
  environment: string;
  secretPath: string;
};

export type TPinCreatedSecretsDTO = {
  sourceFolder: { id: string; envId: string; path: string };
  secretIds: string[];
};

export type TLockDestinationsOfPinnedImportsDTO = { envId: string; path: string }[];

export type TMovePinsOfUpdatedSecretsDTO = {
  sourceFolderId: string;
  secretIds: string[];
};

export type TRemovePinsOfDeletedSecretsDTO = {
  secretIds: string[];
};

export type TSyncPinnedImportDestinationsDTO = {
  projectId: string;
  orgId: string;
  actor: ActorType;
  actorId: string;
  secretImportIds: string[];
};
