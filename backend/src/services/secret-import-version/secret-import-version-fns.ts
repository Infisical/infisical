import { Knex } from "knex";

import { TSecretImports } from "@app/db/schemas";
import { MAX_REPLICATION_DEPTH } from "@app/ee/services/secret-replication/secret-replication-constants";
import { BadRequestError, NotFoundError, throwIfClientDisconnected } from "@app/lib/errors";
import { chunkArray, groupBy, unique } from "@app/lib/fn";

import { SecretImportModifiedEventV1 } from "../secret-import/secret-import-events";
import { INFISICAL_SECRET_VALUE_HIDDEN_MASK } from "../secret/secret-fns";
import { SecretOperations } from "../secret/secret-types";
import {
  ImportPinLineOp,
  TFnApplyImportPinLines,
  TFnAssertPinnedImportNotCyclic,
  TFnComputeImportPinDiff,
  TFnEmitPinnedImportModified,
  TFnFindPinnedImportOrThrow,
  TFnPinSourceVersions,
  TFnReconcileImportPins,
  TFnResolvePinnedKeyWinners,
  TFnResolveSourcePins,
  TFnToPinnedImportedSecret,
  TGetSecretsFromPinnedImportsDTO,
  TImportPinLine,
  TPinnedImportedSecret,
  TPinnedImportReaderFactoryDep,
  TPinnedImportSecrets,
  TPinnedSecretVersion,
  TReconcileImportPinsResult,
  TUnpinnedImport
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

  return Array.from(newestBySecretId, ([secretId, { secretVersionId, version }]) => ({
    secretId,
    secretVersionId,
    version
  }));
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

export const toCommitOperation = (importPinLineOp: string) =>
  importPinLineOp === ImportPinLineOp.Add ? SecretOperations.Create : (importPinLineOp as SecretOperations);

export const computeImportPinDiff = async (
  { secretVersionV2BridgeDAL, secretImportVersionDAL, secretImportId, sourceFolderId }: TFnComputeImportPinDiff,
  tx: Knex
): Promise<TImportPinLine[]> => {
  const sourcePins = sourceFolderId
    ? await resolveSourcePins({ secretVersionV2BridgeDAL, secretImportVersionDAL, sourceFolderId }, tx)
    : [];
  const currentPins = await secretImportVersionDAL.findPinsByImportId(secretImportId, tx);
  const currentPinBySecretId = new Map(currentPins.map((pin) => [pin.secretId, pin]));
  const sourceSecretIds = new Set(sourcePins.map(({ secretId }) => secretId));

  const lines: TImportPinLine[] = [];
  sourcePins.forEach(({ secretId, secretVersionId, version }) => {
    const currentPin = currentPinBySecretId.get(secretId);
    if (!currentPin) {
      lines.push({
        op: ImportPinLineOp.Add,
        secretId,
        fromSecretVersionId: null,
        toSecretVersionId: secretVersionId
      });
    } else if (currentPin.version < version) {
      lines.push({
        op: ImportPinLineOp.Update,
        secretId,
        fromSecretVersionId: currentPin.secretVersionId,
        toSecretVersionId: secretVersionId
      });
    }
  });
  currentPins.forEach(({ secretId, secretVersionId }) => {
    if (sourceSecretIds.has(secretId)) return;
    lines.push({
      op: ImportPinLineOp.Delete,
      secretId,
      fromSecretVersionId: secretVersionId,
      toSecretVersionId: null
    });
  });
  return lines;
};

export const applyImportPinLines = async (
  { secretImportVersionDAL, secretImportId, lines }: TFnApplyImportPinLines,
  tx: Knex
) => {
  const currentPins = await secretImportVersionDAL.findPinsByImportId(secretImportId, tx);
  const currentPinBySecretId = new Map(currentPins.map((pin) => [pin.secretId, pin]));

  const pinsToUpsert: { secretImportId: string; secretVersionId: string; secretId: string }[] = [];
  const pinIdsToDelete: string[] = [];
  const unappliedLines: TFnApplyImportPinLines["lines"] = [];
  lines.forEach((line) => {
    const currentPin = currentPinBySecretId.get(line.secretId);
    if (line.op === ImportPinLineOp.Delete) {
      if (!currentPin) return;
      if (currentPin.secretVersionId === line.fromSecretVersionId) pinIdsToDelete.push(currentPin.id);
      else unappliedLines.push(line);
      return;
    }
    if (!line.toSecretVersionId || line.toVersion === null) {
      unappliedLines.push(line);
      return;
    }
    if (currentPin?.secretVersionId === line.toSecretVersionId) return;
    if (currentPin && currentPin.version > line.toVersion) {
      unappliedLines.push(line);
      return;
    }
    pinsToUpsert.push({ secretImportId, secretVersionId: line.toSecretVersionId, secretId: line.secretId });
  });

  const upsertedCount = await secretImportVersionDAL.upsertNewerPins(pinsToUpsert, tx);
  for (const pinIds of chunkArray(pinIdsToDelete, STALE_PIN_DELETE_CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    await secretImportVersionDAL.delete({ $in: { id: pinIds } }, tx);
  }
  return { upsertedCount, deletedCount: pinIdsToDelete.length, unappliedLines };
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

type TPinnedKeyCollision = { key: string; candidates: TPinnedSecretVersion[] };

const pickNewestVersion = (versions: TPinnedSecretVersion[]) =>
  versions.reduce((newest, version) => (version.createdAt > newest.createdAt ? version : newest));

export const resolvePinnedKeyWinners = async ({
  secretImportDAL,
  secretImportVersionDAL,
  folderDAL,
  sourceFolderId,
  versions
}: TFnResolvePinnedKeyWinners) => {
  const versionsByKey = groupBy(versions, (version) => version.key);
  let pending: (TPinnedKeyCollision & { folderId?: string })[] = Object.entries(versionsByKey)
    .filter(([, candidates]) => candidates.length > 1)
    .map(([key, candidates]) => ({ key, candidates, folderId: sourceFolderId }));
  if (!pending.length) return versions;

  const winnerByKey = new Map<string, TPinnedSecretVersion>();
  for (let depth = 0; pending.length && depth <= MAX_REPLICATION_DEPTH; depth += 1) {
    const undecided: (TPinnedKeyCollision & { folderId: string })[] = [];
    pending.forEach(({ key, candidates, folderId }) => {
      const ownVersion = candidates.find((candidate) => candidate.folderId === folderId);
      if (ownVersion) winnerByKey.set(key, ownVersion);
      else if (folderId) undecided.push({ key, candidates, folderId });
      else winnerByKey.set(key, pickNewestVersion(candidates));
    });
    if (!undecided.length) {
      pending = [];
      break;
    }

    // eslint-disable-next-line no-await-in-loop
    const chainedImports = await secretImportDAL.findPinnedByFolderIds(
      unique(undecided.map(({ folderId }) => folderId))
    );
    const chainedPins = chainedImports.length
      ? // eslint-disable-next-line no-await-in-loop
        await secretImportVersionDAL.find({
          $in: {
            secretImportId: chainedImports.map(({ id }) => id),
            secretId: unique(undecided.flatMap(({ candidates }) => candidates.map(({ secretId }) => secretId)))
          }
        })
      : [];
    const pinnedSecretIdsByImportId = new Map<string, Set<string>>();
    chainedPins.forEach(({ secretImportId, secretId }) => {
      const secretIds = pinnedSecretIdsByImportId.get(secretImportId) ?? new Set<string>();
      secretIds.add(secretId);
      pinnedSecretIdsByImportId.set(secretImportId, secretIds);
    });
    const chainedImportsByFolderId = groupBy(chainedImports, (chainedImport) => chainedImport.folderId);

    const descending: (TPinnedKeyCollision & { chainedImport: (typeof chainedImports)[number] })[] = [];
    undecided.forEach(({ key, candidates, folderId }) => {
      const importsByLastPosition = [...(chainedImportsByFolderId[folderId] ?? [])].reverse();
      for (const chainedImport of importsByLastPosition) {
        const heldSecretIds = pinnedSecretIdsByImportId.get(chainedImport.id);
        const heldCandidates = candidates.filter(({ secretId }) => heldSecretIds?.has(secretId));
        if (heldCandidates.length === 1) {
          winnerByKey.set(key, heldCandidates[0]);
          return;
        }
        if (heldCandidates.length > 1) {
          descending.push({ key, candidates: heldCandidates, chainedImport });
          return;
        }
      }
      winnerByKey.set(key, pickNewestVersion(candidates));
    });

    const chainedSourceFolders = descending.length
      ? // eslint-disable-next-line no-await-in-loop
        await folderDAL.findByManySecretPath(
          descending.map(({ chainedImport }) => ({
            envId: chainedImport.importEnv.id,
            secretPath: chainedImport.importPath
          }))
        )
      : [];
    pending = descending.map(({ key, candidates }, index) => ({
      key,
      candidates,
      folderId: chainedSourceFolders[index]?.id
    }));
  }

  pending.forEach(({ key, candidates }) => winnerByKey.set(key, pickNewestVersion(candidates)));
  return versions.filter((version) => (winnerByKey.get(version.key) ?? version) === version);
};

export const toPinnedImportedSecret = ({
  version,
  decryptor,
  viewSecretValue,
  environment,
  secretPath
}: TFnToPinnedImportedSecret): TPinnedImportedSecret => ({
  id: version.secretId,
  _id: version.secretId,
  version: version.version,
  type: version.type,
  key: version.key,
  secretKey: version.key,
  encryptedValue: version.encryptedValue,
  encryptedComment: version.encryptedComment,
  reminderNote: version.reminderNote,
  reminderRepeatDays: version.reminderRepeatDays,
  skipMultilineEncoding: version.skipMultilineEncoding,
  metadata: Array.isArray(version.metadata) ? null : version.metadata,
  userId: version.userId,
  folderId: version.folderId,
  createdAt: version.createdAt,
  updatedAt: version.updatedAt,
  secretValue: viewSecretValue ? decryptor(version.encryptedValue) : INFISICAL_SECRET_VALUE_HIDDEN_MASK,
  secretValueHidden: !viewSecretValue,
  secretComment: decryptor(version.encryptedComment),
  secretTags: version.tags,
  tags: version.tags,
  secretMetadata: version.secretMetadata.map((meta) => ({
    key: meta.key,
    value: meta.encryptedValue ? decryptor(meta.encryptedValue) : meta.value || "",
    isEncrypted: Boolean(meta.encryptedValue)
  })),
  environment,
  secretPath,
  workspace: ""
});

export type TPinnedImportReader = ReturnType<typeof pinnedImportReaderFactory>;

export const pinnedImportReaderFactory = ({
  secretImportDAL,
  secretImportVersionDAL,
  folderDAL
}: TPinnedImportReaderFactoryDep) => {
  const getSecretsFromPinnedImports = async ({
    folderIds,
    decryptor,
    viewSecretValue,
    hasSecretAccess,
    importAccessScopeByFolderId,
    abortSignal,
    onSecretsLoaded
  }: TGetSecretsFromPinnedImportsDTO) => {
    const pinnedImports = await secretImportDAL.findPinnedByFolderIds(folderIds);
    if (!pinnedImports.length) return [];

    const sourceFolders = await folderDAL.findByManySecretPath(
      pinnedImports.map(({ importEnv, importPath }) => ({ envId: importEnv.id, secretPath: importPath }))
    );
    const pinnedVersions = await secretImportVersionDAL.findPinnedVersionsByImportIds(
      pinnedImports.map(({ id }) => id)
    );
    onSecretsLoaded?.(pinnedVersions.length);
    throwIfClientDisconnected(abortSignal);

    const pinnedVersionsByImportId = groupBy(pinnedVersions, (version) => version.secretImportId);
    const pinnedImportSecrets: TPinnedImportSecrets[] = [];
    for (const [index, { id, folderId, importEnv, importPath, position }] of pinnedImports.entries()) {
      const sourceFolderId = sourceFolders[index]?.id;
      // eslint-disable-next-line no-await-in-loop
      const versions = await resolvePinnedKeyWinners({
        secretImportDAL,
        secretImportVersionDAL,
        folderDAL,
        sourceFolderId,
        versions: pinnedVersionsByImportId[id] ?? []
      });
      const secretPath = importAccessScopeByFolderId?.get(folderId)?.secretPath ?? "";
      pinnedImportSecrets.push({
        secretPath: importPath,
        environment: importEnv.slug,
        accessScope: { environment: importEnv.slug, secretPath: importPath },
        environmentInfo: importEnv,
        folderId: sourceFolderId,
        id,
        importId: id,
        importFolderId: folderId,
        crossProjectImport: false,
        position,
        secrets: versions
          .filter((version) =>
            hasSecretAccess(
              importEnv.slug,
              importPath,
              version.key,
              version.tags.map((tag) => tag.slug)
            )
          )
          .map((version) =>
            toPinnedImportedSecret({ version, decryptor, viewSecretValue, environment: importEnv.slug, secretPath })
          )
      });
    }
    return pinnedImportSecrets;
  };

  // TODO: remove once direct imports are converted to pinned imports. Until then the source folder of a pinned import,
  // or a folder further down its chain of pinned imports, can hold imports that are not pinned. Their secrets are not
  // in the pins, so reads find those imports here and resolve them live.
  const findUnpinnedImportsInPinnedChains = async (sourceFolderIds: string[]) => {
    const unpinnedImportsBySourceFolderId: Record<string, TUnpinnedImport[]> = {};
    const visitedChainFolders = new Set<string>();
    let chainFolders = sourceFolderIds.map((sourceFolderId) => ({ sourceFolderId, folderId: sourceFolderId }));
    for (let depth = 0; chainFolders.length && depth <= MAX_REPLICATION_DEPTH; depth += 1) {
      chainFolders = chainFolders.filter(({ sourceFolderId, folderId }) => {
        const chainFolderKey = `${sourceFolderId}:${folderId}`;
        if (visitedChainFolders.has(chainFolderKey)) return false;
        visitedChainFolders.add(chainFolderKey);
        return true;
      });
      const folderIds = unique(chainFolders.map(({ folderId }) => folderId));
      if (!folderIds.length) break;

      // eslint-disable-next-line no-await-in-loop
      const [unpinnedImports, pinnedImports] = await Promise.all([
        secretImportDAL.findByFolderIds(folderIds),
        secretImportDAL.findPinnedByFolderIds(folderIds)
      ]);
      const unpinnedImportsByFolderId = groupBy(unpinnedImports, (unpinnedImport) => unpinnedImport.folderId);
      const pinnedImportsByFolderId = groupBy(pinnedImports, (pinnedImport) => pinnedImport.folderId);
      chainFolders.forEach(({ sourceFolderId, folderId }) => {
        const unpinnedImportsInFolder = unpinnedImportsByFolderId[folderId];
        if (!unpinnedImportsInFolder?.length) return;
        unpinnedImportsBySourceFolderId[sourceFolderId] = [
          ...(unpinnedImportsBySourceFolderId[sourceFolderId] ?? []),
          ...unpinnedImportsInFolder
        ];
      });

      const chainedImports = chainFolders.flatMap(({ sourceFolderId, folderId }) =>
        (pinnedImportsByFolderId[folderId] ?? []).map((pinnedImport) => ({ sourceFolderId, pinnedImport }))
      );
      if (!chainedImports.length) break;
      // eslint-disable-next-line no-await-in-loop
      const chainedSourceFolders = await folderDAL.findByManySecretPath(
        chainedImports.map(({ pinnedImport }) => ({
          envId: pinnedImport.importEnv.id,
          secretPath: pinnedImport.importPath
        }))
      );
      chainFolders = chainedImports.flatMap(({ sourceFolderId }, index) => {
        const folderId = chainedSourceFolders[index]?.id;
        return folderId ? [{ sourceFolderId, folderId }] : [];
      });
    }
    return unpinnedImportsBySourceFolderId;
  };

  return { getSecretsFromPinnedImports, findUnpinnedImportsInPinnedChains };
};
