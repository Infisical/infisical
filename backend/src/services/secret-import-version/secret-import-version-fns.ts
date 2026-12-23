import { Knex } from "knex";

import { TSecretImports } from "@app/db/schemas";
import { ProjectEvents, TProjectEventPayload } from "@app/ee/services/project-events/project-events-types";
import { shouldApplyPolicy } from "@app/ee/services/secret-change-policy/secret-change-policy-fns";
import { MAX_REPLICATION_DEPTH } from "@app/ee/services/secret-replication/secret-replication-constants";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError, throwIfClientDisconnected } from "@app/lib/errors";
import { chunkArray, groupBy, unique } from "@app/lib/fn";

import { toImportedSecretFields } from "../secret-import/secret-import-fns";
import { SecretOperations } from "../secret/secret-types";
import {
  ImportPinLineOp,
  TFnApplyImportPinLines,
  TFnAssertPinnedImportNotCyclic,
  TFnComputeImportPinDiff,
  TFnFindPinnedImportOrThrow,
  TFnPinSourceVersions,
  TFnReconcileImportPins,
  TFnResolvePinnedKeyWinners,
  TFnResolveSourcePins,
  TFnToImportDestinationSync,
  TFnToPinnedImportedSecret,
  TGetSecretsFromPinnedImportsDTO,
  THeldImport,
  TImportedSourcePin,
  TImportPinLine,
  TOwnSourcePin,
  TPinnedImportedSecret,
  TPinnedImportReaderFactoryDep,
  TPinnedImportSecrets,
  TPinnedSecretVersion,
  TPinPolicyScope,
  TPolicyCheckedImport,
  TReconcileImportPinsResult,
  TSourcePin,
  TUnpinnedImport
} from "./secret-import-version-types";

const STALE_PIN_DELETE_CHUNK_SIZE = 1000;

export const toPinStatus = (replicationStatus: string | null) => ({
  lastReplicated: new Date(),
  replicationStatus,
  isReplicationSuccess: replicationStatus === null
});

export const toImportDestinationSync = ({
  projectId,
  orgId,
  actor,
  actorId,
  destinationFolder: { path: secretPath, environmentSlug, environmentName }
}: TFnToImportDestinationSync) => {
  const events: TProjectEventPayload[] = [
    { type: ProjectEvents.SecretImportMutation, projectId, secretPath, environment: environmentSlug }
  ];
  return { projectId, orgId, secretPath, environmentSlug, environmentName, actorId, actor, events };
};

const deletePinsInChunks = async (
  secretImportVersionDAL: Pick<TFnReconcileImportPins["secretImportVersionDAL"], "delete">,
  pinIds: string[],
  tx: Knex
) => {
  for (const chunkedPinIds of chunkArray(pinIds, STALE_PIN_DELETE_CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    await secretImportVersionDAL.delete({ $in: { id: chunkedPinIds } }, tx);
  }
};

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

export const pickSourcePinsByKey = (ownPins: TOwnSourcePin[], importedPins: TImportedSourcePin[]): TSourcePin[] => {
  const winnerByKey = new Map<string, TOwnSourcePin & { secretImportId?: string }>();
  ownPins.forEach((ownPin) => winnerByKey.set(ownPin.key, ownPin));
  [...importedPins]
    .sort((a, b) => b.position - a.position)
    .forEach((importedPin) => {
      const winner = winnerByKey.get(importedPin.key);
      const isNewerVersionOfWinner = winner?.secretId === importedPin.secretId && winner.version < importedPin.version;
      const isNewerPinOfSameImport =
        winner?.secretImportId === importedPin.secretImportId && winner.createdAt < importedPin.createdAt;
      if (!winner || isNewerVersionOfWinner || isNewerPinOfSameImport) winnerByKey.set(importedPin.key, importedPin);
    });

  const newestBySecretId = new Map<string, TSourcePin>();
  winnerByKey.forEach(({ secretId, secretVersionId, version }) => {
    const current = newestBySecretId.get(secretId);
    if (!current || current.version < version) newestBySecretId.set(secretId, { secretId, secretVersionId, version });
  });
  return Array.from(newestBySecretId.values());
};

export const resolveSourcePins = async (
  { secretVersionV2BridgeDAL, secretImportVersionDAL, sourceFolderId }: TFnResolveSourcePins,
  tx?: Knex
): Promise<TSourcePin[]> => {
  if (!sourceFolderId) return [];
  const latestVersions = await secretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId(sourceFolderId, tx);
  const importedPins = await secretImportVersionDAL.findPinsByImportFolderId(sourceFolderId, tx);

  return pickSourcePinsByKey(
    latestVersions.map(({ id, secretId, version, key, createdAt }) => ({
      secretId,
      secretVersionId: id,
      version,
      key,
      createdAt
    })),
    importedPins
  );
};

export const pinSourceVersions = async (
  {
    folderDAL,
    secretVersionV2BridgeDAL,
    secretImportVersionDAL,
    secretImportDAL,
    projectId,
    secretImportId,
    source
  }: TFnPinSourceVersions,
  tx: Knex
) => {
  const sourceFolder = await folderDAL.findBySecretPath(projectId, source.environment, source.secretPath, tx);
  if (sourceFolder) {
    const sourcePins = await resolveSourcePins(
      { secretVersionV2BridgeDAL, secretImportVersionDAL, sourceFolderId: sourceFolder.id },
      tx
    );
    await secretImportVersionDAL.batchInsert(
      sourcePins.map(({ secretId, secretVersionId }) => ({ secretImportId, secretVersionId, secretId })),
      tx
    );
  }
  return secretImportDAL.updateById(secretImportId, toPinStatus(null), tx);
};

export const reconcileImportPins = async (
  { secretImportVersionDAL, secretImportId, sourcePins }: TFnReconcileImportPins,
  tx: Knex
): Promise<TReconcileImportPinsResult> => {
  const upsertedCount = await secretImportVersionDAL.upsertNewerPins(
    sourcePins.map(({ secretId, secretVersionId }) => ({ secretImportId, secretVersionId, secretId })),
    tx
  );

  const sourceSecretIds = new Set(sourcePins.map(({ secretId }) => secretId));
  const currentPins = await secretImportVersionDAL.find({ secretImportId }, { tx });
  const stalePinIds = currentPins.filter(({ secretId }) => !sourceSecretIds.has(secretId)).map(({ id }) => id);
  await deletePinsInChunks(secretImportVersionDAL, stalePinIds, tx);

  return { upsertedCount, deletedCount: stalePinIds.length };
};

export const toCommitOperation = (importPinLineOp: string) =>
  importPinLineOp === ImportPinLineOp.Add ? SecretOperations.Create : (importPinLineOp as SecretOperations);

export const computeImportPinDiff = async (
  { secretVersionV2BridgeDAL, secretImportVersionDAL, secretImportId, sourceFolderId }: TFnComputeImportPinDiff,
  tx: Knex
): Promise<TImportPinLine[]> => {
  const sourcePins = await resolveSourcePins({ secretVersionV2BridgeDAL, secretImportVersionDAL, sourceFolderId }, tx);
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
  const liveSecretIds = await secretImportVersionDAL.findLiveSecretIds(
    lines.flatMap(({ op, secretId }) => (op === ImportPinLineOp.Delete ? [] : [secretId])),
    tx
  );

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
    if (!liveSecretIds.has(line.secretId) || (currentPin && currentPin.version > line.toVersion)) {
      unappliedLines.push(line);
      return;
    }
    pinsToUpsert.push({ secretImportId, secretVersionId: line.toSecretVersionId, secretId: line.secretId });
  });

  const upsertedCount = await secretImportVersionDAL.upsertNewerPins(pinsToUpsert, tx);
  await deletePinsInChunks(secretImportVersionDAL, pinIdsToDelete, tx);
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

export const resolvePinnedKeyWinners = ({ sourceFolderId, versions }: TFnResolvePinnedKeyWinners) => {
  const winnerByKey = new Map<string, TPinnedSecretVersion>();
  versions.forEach((version) => {
    const winner = winnerByKey.get(version.key);
    if (!winner) {
      winnerByKey.set(version.key, version);
      return;
    }
    if (winner.folderId === sourceFolderId) return;
    if (version.folderId === sourceFolderId || version.createdAt > winner.createdAt) {
      winnerByKey.set(version.key, version);
    }
  });
  return versions.filter((version) => winnerByKey.get(version.key) === version);
};

const toPinnedImportedSecret = ({ version, ...readOptions }: TFnToPinnedImportedSecret): TPinnedImportedSecret => ({
  id: version.secretId,
  version: version.version,
  type: version.type,
  key: version.key,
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
  ...toImportedSecretFields({ ...version, id: version.secretId, tags: [] }, readOptions)
});

export type TPinnedImportReader = ReturnType<typeof pinnedImportReaderFactory>;

export const pinnedImportReaderFactory = ({
  secretImportDAL,
  secretImportVersionDAL,
  folderDAL,
  secretChangePolicyService
}: TPinnedImportReaderFactoryDep) => {
  const findImportsHeldByChangePolicy = async (
    secretImports: TPolicyCheckedImport[],
    { projectId, actor }: TPinPolicyScope,
    tx?: Knex
  ) => {
    const heldImports = new Map<string, THeldImport>();
    const candidates = secretImports.filter(({ ignoreChangePolicy }) => !ignoreChangePolicy);
    if (!candidates.length || (actor !== ActorType.USER && actor !== ActorType.IDENTITY)) return heldImports;

    const destinationFolders = await folderDAL.findSecretPathByFolderIds(
      projectId,
      unique(candidates.map(({ folderId }) => folderId)),
      tx
    );
    const destinationFolderById = new Map(
      destinationFolders.flatMap((destinationFolder) =>
        destinationFolder ? [[destinationFolder.id, destinationFolder] as const] : []
      )
    );
    const destinationPathsByEnvironment = groupBy(
      Array.from(destinationFolderById.values()),
      ({ environmentSlug }) => environmentSlug
    );
    for (const [environmentSlug, environmentFolders] of Object.entries(destinationPathsByEnvironment)) {
      // eslint-disable-next-line no-await-in-loop
      const policyByPath = await secretChangePolicyService.getSecretApprovalPolicyByPaths(
        projectId,
        environmentSlug,
        unique(environmentFolders.map(({ path }) => path)),
        tx
      );
      candidates.forEach((secretImport) => {
        const destinationFolder = destinationFolderById.get(secretImport.folderId);
        if (!destinationFolder || destinationFolder.environmentSlug !== environmentSlug) return;
        const policy = policyByPath.get(destinationFolder.path);
        if (!shouldApplyPolicy(policy, actor)) return;
        heldImports.set(secretImport.id, {
          policyId: policy.id,
          destinationFolder: {
            id: destinationFolder.id,
            path: destinationFolder.path,
            environmentSlug: destinationFolder.environmentSlug
          }
        });
      });
    }
    return heldImports;
  };

  const getSecretsFromPinnedImports = async ({
    folderIds,
    decryptor,
    viewSecretValue,
    hasSecretAccess,
    hasSecretValueAccess,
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
      const versions = resolvePinnedKeyWinners({ sourceFolderId, versions: pinnedVersionsByImportId[id] ?? [] });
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
          .filter((version) => hasSecretAccess(importEnv.slug, importPath, version.key, []))
          .map((version) =>
            toPinnedImportedSecret({
              version,
              decryptor,
              viewSecretValue:
                viewSecretValue && (hasSecretValueAccess?.(importEnv.slug, importPath, version.key, []) ?? true),
              environment: importEnv.slug,
              secretPath
            })
          )
      });
    }
    return pinnedImportSecrets;
  };

  // TODO: remove once direct imports are converted to pinned imports. Until then the source folder of a pinned import,
  // or a folder further down its chain of pinned imports, can hold imports that are not pinned. Their secrets are not
  // in the pins, so reads find those imports here and resolve them live. The first import that has a key serves it, so
  // they come nearest folder first and, within a folder, last position first.
  // TODO: a pinned import whose folder is under a change policy is the exception: its readers skip these imports
  // (`findImportsHeldByChangePolicy`), so it never serves their secrets and no change request ever lists them. The
  // chain stops at such an import too, or a folder that pins its folder would serve secrets that folder does not. Once
  // direct imports are pinned, those secrets chain into its pins and reach it through a change request.
  const findUnpinnedImportsInPinnedChains = async (sourceFolderIds: string[], projectId: string) => {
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
          ...[...unpinnedImportsInFolder].reverse()
        ];
      });

      // eslint-disable-next-line no-await-in-loop
      const heldImports = await findImportsHeldByChangePolicy(pinnedImports, { projectId, actor: ActorType.USER });
      const chainedImports = chainFolders.flatMap(({ sourceFolderId, folderId }) =>
        (pinnedImportsByFolderId[folderId] ?? [])
          .filter(({ id }) => !heldImports.has(id))
          .reverse()
          .map((pinnedImport) => ({ sourceFolderId, pinnedImport }))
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

  return { getSecretsFromPinnedImports, findUnpinnedImportsInPinnedChains, findImportsHeldByChangePolicy };
};
