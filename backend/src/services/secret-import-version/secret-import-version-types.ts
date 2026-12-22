import { TSecretImports } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TSecretsPermission } from "@app/domains/secrets-manager/secrets/ce/module";
import { TSecretChangePolicyServiceFactory } from "@app/ee/services/secret-change-policy/secret-change-policy-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretImportDALFactory } from "../secret-import/secret-import-dal";
import { TSecretImportSecretsV2 } from "../secret-import/secret-import-fns";
import { TCreateSecretImportDTO } from "../secret-import/secret-import-types";
import { TSecretVersionV2DALFactory } from "../secret-v2-bridge/secret-version-dal";
import { TSecretImportVersionDALFactory } from "./secret-import-version-dal";

export type TCreatePinnedSecretImportDTO = Omit<TCreateSecretImportDTO, "isReplication">;

export type TResyncPinnedSecretImportDTO = Pick<TCreateSecretImportDTO, "actor" | "projectId"> & {
  permission: TSecretsPermission["permission"];
  secretImport: { id: string; importPath: string; importEnv: { slug: string; name: string } };
};

type TReplicatedImportSource = Pick<TSecretImports, "folderId" | "importEnv" | "importPath">;

export type TDeleteTwinOfReplicatedImportDTO = Pick<TCreateSecretImportDTO, "actor"> & {
  replicatedImport: TReplicatedImportSource;
};

export type TRepointTwinOfReplicatedImportDTO = Pick<TCreateSecretImportDTO, "actor" | "projectId"> & {
  replicatedImport: TReplicatedImportSource;
  sourceEnv: { id: string; slug: string; name: string };
  sourcePath: string;
};

export type TPinnedImportSource = {
  environment: string;
  secretPath: string;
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
  sourceFolderId?: string;
};

export type TSourcePin = { secretId: string; secretVersionId: string; version: number };

export type TOwnSourcePin = TSourcePin & { key: string; createdAt: Date };

export type TImportedSourcePin = TOwnSourcePin & { secretImportId: string; position: number };

export type TFnPinSourceVersions = {
  folderDAL: Pick<TSecretFolderDALFactory, "findBySecretPath">;
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "findLatestSharedVersionsByFolderId">;
  secretImportVersionDAL: Pick<TSecretImportVersionDALFactory, "batchInsert" | "findPinsByImportFolderId">;
  secretImportDAL: Pick<TSecretImportDALFactory, "updateById">;
  projectId: string;
  secretImportId: string;
  source: TPinnedImportSource;
};

export type TPinnedImportSourcePath = { envId: string; secretPath: string };

export type TFnReconcileImportPins = {
  secretImportVersionDAL: Pick<TSecretImportVersionDALFactory, "upsertNewerPins" | "find" | "delete">;
  secretImportId: string;
  sourcePins: TSourcePin[];
};

export type TReconcileImportPinsResult = {
  upsertedCount: number;
  deletedCount: number;
};

export const PINS_AWAITING_APPROVAL_STATUS =
  "The source has newer secret versions waiting for approval in a secret change request. The import keeps serving its current versions until the request is merged.";

export const PINS_CHANGE_REQUEST_CLOSED_STATUS =
  "The change request with the source's newer secret versions was closed. The import keeps serving its current versions until its source changes again.";

export const PIN_DESTINATION_SYNC_FAILED_STATUS =
  "This import pins the source's latest secret versions, but the secret syncs and imports that read its folder could not be notified. They are updated on the next change to the source, or when this import is resynced.";

export enum ImportPinLineOp {
  Add = "add",
  Update = "update",
  Delete = "delete"
}

export type TImportPinLine = {
  op: ImportPinLineOp;
  secretId: string;
  fromSecretVersionId: string | null;
  toSecretVersionId: string | null;
};

export type TFnComputeImportPinDiff = {
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "findLatestSharedVersionsByFolderId">;
  secretImportVersionDAL: Pick<TSecretImportVersionDALFactory, "findPinsByImportFolderId" | "findPinsByImportId">;
  secretImportId: string;
  sourceFolderId?: string;
};

export type TApprovedImportPinLine = TImportPinLine & { id: string; toVersion: number | null };

export type TFnApplyImportPinLines = {
  secretImportVersionDAL: Pick<
    TSecretImportVersionDALFactory,
    "findPinsByImportId" | "findLiveSecretIds" | "upsertNewerPins" | "delete"
  >;
  secretImportId: string;
  lines: TApprovedImportPinLine[];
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
};

export type TPinnedImportSecrets = TSecretImportSecretsV2 & { position: number };

export type TUnpinnedImport = Awaited<ReturnType<TSecretImportDALFactory["findByFolderIds"]>>[number];

export type TSecretAccessCheck = (
  environment: string,
  secretPath: string,
  secretName: string,
  secretTagSlugs: string[]
) => boolean;

export type TGetSecretsFromPinnedImportsDTO = {
  folderIds: string[];
  decryptor: (value?: Buffer | null) => string;
  viewSecretValue: boolean;
  hasSecretAccess: TSecretAccessCheck;
  hasSecretValueAccess?: TSecretAccessCheck;
  importAccessScopeByFolderId?: Map<string, { environment: string; secretPath: string }>;
  abortSignal?: AbortSignal;
  onSecretsLoaded?: (loadedSecretCount: number) => void;
};

export type TPinnedImportReaderFactoryDep = {
  secretImportDAL: Pick<TSecretImportDALFactory, "findPinnedByFolderIds" | "findByFolderIds">;
  secretImportVersionDAL: Pick<TSecretImportVersionDALFactory, "findPinnedVersionsByImportIds">;
  folderDAL: Pick<TSecretFolderDALFactory, "findByManySecretPath" | "findSecretPathByFolderIds">;
  secretChangePolicyService: Pick<TSecretChangePolicyServiceFactory, "getSecretApprovalPolicyByPaths">;
};

export type TFnResolvePinnedKeyWinners = {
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

export type TPinWriteActor = {
  projectId: string;
  actor: ActorType;
  actorId: string;
  actorOrgId: string;
};

export type THoldImportPinsForApprovalDTO = TPinWriteActor & {
  secretImportId: string;
  policyId: string;
  destinationFolder: { id: string; path: string; environmentSlug: string };
  isSourceDeleted?: boolean;
};

export type TPinPolicyScope = Pick<TPinWriteActor, "projectId" | "actor">;

export type TPolicyCheckedImport = { id: string; folderId: string; ignoreChangePolicy: boolean };

export type THeldImport = Omit<THoldImportPinsForApprovalDTO, keyof TPinWriteActor | "secretImportId">;

export type TPinCreatedSecretsDTO = TPinPolicyScope & {
  sourceFolder: { id: string; envId: string; path: string };
  secretIds: string[];
};

export type TMovePinsOfUpdatedSecretsDTO = TPinPolicyScope & {
  sourceFolderId: string;
  secretIds: string[];
};

export type TRemovePinsOfDeletedSecretsDTO = TPinPolicyScope & {
  secretIds: string[];
};

export type TReconcilePinsOfSourcePathsDTO = {
  projectId: string;
  actor: TActorContext;
  sourcePaths: TPinnedImportSourcePath[];
};

type TPinSyncScope = {
  projectId: string;
  orgId: string;
  actor: ActorType;
  actorId: string;
};

export type TFnToImportDestinationSync = TPinSyncScope & {
  destinationFolder: { path: string; environmentSlug: string; environmentName: string };
};

export type TSyncPinnedImportDestinationsDTO = {
  projectId: string;
  actor: TActorContext;
  secretImportIds: string[];
};

export type TSyncDestinationFoldersDTO = TPinSyncScope & {
  folderIds: string[];
};

export type TSyncDestinationsOfImportsDTO = TPinSyncScope & {
  secretImports: { id: string; folderId: string }[];
};

export type TSoftDeletePinsOfEnvironmentDTO = TPinSyncScope & {
  envId: string;
};

export type TRestorePinsOfEnvironmentDTO = TPinSyncScope & {
  environment: { id: string; slug: string; name: string };
};

export type TReleasePinsOfDeletedEnvironmentDTO = TPinSyncScope & {
  envId: string;
  closedByUserId: string | null;
};
