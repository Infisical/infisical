import { EventModificationType } from "@app/domains/platform/events/ce/module";
import { TEventEmitter } from "@app/lib/knex/event-emitter";

import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretImportDALFactory } from "../secret-import/secret-import-dal";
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
