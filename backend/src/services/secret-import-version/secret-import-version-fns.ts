import { Knex } from "knex";

import { TSecretImports } from "@app/db/schemas";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";

import { SecretImportModifiedEventV1 } from "../secret-import/secret-import-events";
import {
  TFnAssertPinnedImportNotCyclic,
  TFnEmitPinnedImportModified,
  TFnFindPinnedImportOrThrow,
  TFnHasPendingPinChanges,
  TFnPinSourceVersions,
  TFnReconcileImportPins,
  TFnResolveSourcePins,
  TReconcileImportPinsResult
} from "./secret-import-version-types";

const STALE_PIN_DELETE_CHUNK_SIZE = 1000;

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

export const resolveSourcePins = async (
  { secretVersionV2BridgeDAL, secretImportVersionDAL, sourceFolderId }: TFnResolveSourcePins,
  tx?: Knex
) => {
  const latestVersions = await secretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId(sourceFolderId, tx);
  const importedPins = await secretImportVersionDAL.findPinsByImportFolderId(sourceFolderId, tx);

  const newestBySecretId = new Map<string, { secretVersionId: string; version: number }>();
  latestVersions.forEach(({ id, secretId, version }) => {
    newestBySecretId.set(secretId, { secretVersionId: id, version });
  });
  importedPins.forEach(({ secretId, secretVersionId, version }) => {
    const current = newestBySecretId.get(secretId);
    if (!current || current.version < version) newestBySecretId.set(secretId, { secretVersionId, version });
  });

  return Array.from(newestBySecretId, ([secretId, { secretVersionId }]) => ({ secretId, secretVersionId }));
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
  const sourcePins = await resolveSourcePins(
    { secretVersionV2BridgeDAL, secretImportVersionDAL, sourceFolderId: sourceFolder.id },
    tx
  );
  await secretImportVersionDAL.batchInsert(
    sourcePins.map(({ secretId, secretVersionId }) => ({ secretImportId, secretVersionId, secretId })),
    tx
  );
};

export const reconcileImportPins = async (
  { secretVersionV2BridgeDAL, secretImportVersionDAL, secretImportId, sourceFolderId }: TFnReconcileImportPins,
  tx: Knex
): Promise<TReconcileImportPinsResult> => {
  const sourcePins = await resolveSourcePins({ secretVersionV2BridgeDAL, secretImportVersionDAL, sourceFolderId }, tx);
  const upsertedCount = await secretImportVersionDAL.upsertNewerPins(
    sourcePins.map(({ secretId, secretVersionId }) => ({ secretImportId, secretVersionId, secretId })),
    tx
  );

  const sourceSecretIds = new Set(sourcePins.map(({ secretId }) => secretId));
  const currentPins = await secretImportVersionDAL.find({ secretImportId }, { tx });
  const stalePinIds = currentPins.filter(({ secretId }) => !sourceSecretIds.has(secretId)).map(({ id }) => id);
  for (const pinIds of chunkArray(stalePinIds, STALE_PIN_DELETE_CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    await secretImportVersionDAL.delete({ $in: { id: pinIds } }, tx);
  }

  return { upsertedCount, deletedCount: stalePinIds.length };
};

export const hasPendingPinChanges = async ({
  secretVersionV2BridgeDAL,
  secretImportVersionDAL,
  secretImportId,
  sourceFolderId
}: TFnHasPendingPinChanges) => {
  const sourcePins = await resolveSourcePins({ secretVersionV2BridgeDAL, secretImportVersionDAL, sourceFolderId });
  const currentPins = await secretImportVersionDAL.find({ secretImportId });
  if (sourcePins.length !== currentPins.length) return true;
  const currentVersionBySecretId = new Map(currentPins.map((pin) => [pin.secretId, pin.secretVersionId]));
  return sourcePins.some(({ secretId, secretVersionId }) => currentVersionBySecretId.get(secretId) !== secretVersionId);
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
