import { Knex } from "knex";

import { TSecretImports } from "@app/db/schemas";
import { BadRequestError, NotFoundError } from "@app/lib/errors";

import { SecretImportModifiedEventV1 } from "../secret-import/secret-import-events";
import {
  TFnAssertPinnedImportNotCyclic,
  TFnEmitPinnedImportModified,
  TFnFindPinnedImportOrThrow,
  TFnPinSourceVersions
} from "./secret-import-version-types";

export const emitPinnedImportModified = (
  { eventEmitter, secretImportId, projectId, environment, secretPath, modificationType }: TFnEmitPinnedImportModified,
  tx: Knex
) =>
  eventEmitter.emit(
    [SecretImportModifiedEventV1.build({ secretImportId, projectId, environment, secretPath, modificationType })],
    tx
  );

export const assertPinnedImportNotCyclic = async ({
  folderDAL,
  secretImportDAL,
  projectId,
  destination,
  source
}: TFnAssertPinnedImportNotCyclic) => {
  if (destination.environment === source.environment && destination.secretPath === source.secretPath) {
    throw new BadRequestError({ message: "Cyclic import not allowed" });
  }
  const sourceFolder = await folderDAL.findBySecretPath(projectId, source.environment, source.secretPath);
  if (!sourceFolder) return;
  const reverseImport = await secretImportDAL.findOne({
    folderId: sourceFolder.id,
    importEnv: destination.environmentId,
    importPath: destination.secretPath
  });
  if (reverseImport) throw new BadRequestError({ message: "Cyclic import not allowed" });
};

export const pinSourceVersions = async (
  {
    folderDAL,
    secretVersionV2BridgeDAL,
    secretImportVersionDAL,
    projectId,
    secretImportId,
    source
  }: TFnPinSourceVersions,
  tx: Knex
) => {
  const sourceFolder = await folderDAL.findBySecretPath(projectId, source.environment, source.secretPath, tx);
  if (!sourceFolder) return;
  const latestVersions = await secretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId(sourceFolder.id, tx);
  await secretImportVersionDAL.batchInsert(
    latestVersions.map(({ id, secretId }) => ({ secretImportId, secretVersionId: id, secretId })),
    tx
  );
};

export const findPinnedImportOrThrow = async (
  { secretImportDAL, folderId, id }: TFnFindPinnedImportOrThrow,
  tx: Knex
): Promise<TSecretImports> => {
  const secretImport = await secretImportDAL.findOne({ folderId, id }, tx);
  if (!secretImport) throw new NotFoundError({ message: `Secret import with ID '${id}' not found` });
  if (!secretImport.isPinned) {
    throw new BadRequestError({ message: `Secret import with ID '${id}' does not pin secret versions` });
  }
  return secretImport;
};
