/* eslint-disable no-await-in-loop -- imports are converted one after another on purpose */
import { Knex } from "knex";

import { TableName } from "../../schemas";

const RESERVED_REPLICATION_FOLDER_PREFIX = "__reserve_replication_";
const ROOT_FOLDER_NAME = "root";
const SHARED_SECRET_TYPE = "shared";
const PINNABLE_PROJECT_VERSION = 3;
const STATEMENT_TIMEOUT_MS = 60_000;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_NOT_AVAILABLE_CODE = "55P03";
const MAX_PARENT_VERSION_HOPS = 20;
const CHUNK_SIZE = 1000;

export enum PinTwinSkipReason {
  ProjectNotV3 = "project-not-v3",
  CrossProjectSource = "cross-project-source",
  PendingDeletion = "pending-deletion",
  ImportChanged = "import-changed",
  DestinationFolderBusy = "destination-folder-busy",
  ReservedFolderMissing = "reserved-folder-missing",
  UnpinnedImportInSource = "unpinned-import-in-source",
  SourceImportNotConverted = "source-import-not-converted",
  NoMatchingVersion = "no-matching-version",
  SharedKey = "shared-key",
  AmbiguousMatch = "ambiguous-match",
  Error = "error"
}

export type TReservedCopy = {
  key: string;
  encryptedValue: Buffer | null;
  parentVersionIds: string[];
};

export type TPinCandidate = {
  secretVersionId: string;
  secretId: string;
  key: string;
  version: number;
  encryptedValue: Buffer | null;
};

export type TLiveSourceSecret = { secretId: string; key: string; position?: number };

export type TTwinPin = { secretId: string; secretVersionId: string };

type TMatchResult = { pins: TTwinPin[] } | { reason: PinTwinSkipReason; key: string };

const hasSameCiphertext = (a: Buffer | null, b: Buffer | null) => (a && b ? a.equals(b) : a === b);

const pickLiveWinnerByKey = (liveSourceSecrets: TLiveSourceSecret[]) => {
  const winnerByKey = new Map<string, TLiveSourceSecret>();
  liveSourceSecrets.forEach((secret) => {
    const winner = winnerByKey.get(secret.key);
    const isOwn = secret.position === undefined;
    const beatsWinner =
      !winner || (winner.position !== undefined && (isOwn || (secret.position as number) > winner.position));
    if (beatsWinner) winnerByKey.set(secret.key, secret);
  });
  return winnerByKey;
};

export const matchReservedCopiesToSourceVersions = ({
  copies,
  candidates,
  liveSourceSecrets
}: {
  copies: TReservedCopy[];
  candidates: TPinCandidate[];
  liveSourceSecrets: TLiveSourceSecret[];
}): TMatchResult => {
  const candidatesByKey = new Map<string, TPinCandidate[]>();
  candidates.forEach((candidate) => {
    candidatesByKey.set(candidate.key, [...(candidatesByKey.get(candidate.key) ?? []), candidate]);
  });
  const winnerByKey = pickLiveWinnerByKey(liveSourceSecrets);
  const liveSecretIdsByKey = new Map<string, Set<string>>();
  liveSourceSecrets.forEach(({ key, secretId }) => {
    liveSecretIdsByKey.set(key, (liveSecretIdsByKey.get(key) ?? new Set<string>()).add(secretId));
  });

  const pinBySecretId = new Map<string, TTwinPin>();
  for (const copy of copies) {
    const sameKey = candidatesByKey.get(copy.key) ?? [];
    const parents = sameKey.filter(({ secretVersionId }) => copy.parentVersionIds.includes(secretVersionId));
    const matches = parents.length
      ? parents
      : sameKey.filter(({ encryptedValue }) => hasSameCiphertext(encryptedValue, copy.encryptedValue));
    if (!matches.length) return { reason: PinTwinSkipReason.NoMatchingVersion, key: copy.key };

    const winnerSecretId = winnerByKey.get(copy.key)?.secretId;
    const matchedSecretIds = new Set(matches.map(({ secretId }) => secretId));
    let secretId: string | undefined;
    if (matchedSecretIds.size === 1) [secretId] = matchedSecretIds;
    else if (winnerSecretId && matchedSecretIds.has(winnerSecretId)) secretId = winnerSecretId;
    if (!secretId) return { reason: PinTwinSkipReason.SharedKey, key: copy.key };

    const liveSecretIds = liveSecretIdsByKey.get(copy.key);
    if (liveSecretIds && liveSecretIds.size > 1 && liveSecretIds.has(secretId) && secretId !== winnerSecretId) {
      return { reason: PinTwinSkipReason.SharedKey, key: copy.key };
    }
    if (pinBySecretId.has(secretId)) return { reason: PinTwinSkipReason.AmbiguousMatch, key: copy.key };

    const newest = matches
      .filter((match) => match.secretId === secretId)
      .reduce((a, b) => (b.version > a.version ? b : a));
    pinBySecretId.set(secretId, { secretId, secretVersionId: newest.secretVersionId });
  }
  return { pins: Array.from(pinBySecretId.values()) };
};

type TLegacyImportRow = {
  id: string;
  folderId: string;
  importEnv: string;
  importPath: string;
  projectId: string;
  projectVersion: number;
  sourceProjectId: string;
  isPendingDeletion: boolean;
};

type TConvertOutcome =
  | { status: "converted"; pinCount: number }
  | { status: "deferred" }
  | { status: "skipped"; reason: PinTwinSkipReason; detail?: string };

const chunk = <T>(items: T[]) => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK_SIZE) chunks.push(items.slice(i, i + CHUNK_SIZE));
  return chunks;
};

const isNotReserved = (column: string) => (qb: Knex.QueryBuilder) =>
  void qb.where(column, false).orWhereNull(column);

const twinOf = (knex: Knex, legacyAlias: string) =>
  knex(`${TableName.SecretImport} as twin`)
    .whereRaw(`twin."folderId" = ??."folderId"`, [legacyAlias])
    .whereRaw(`twin."importEnv" = ??."importEnv"`, [legacyAlias])
    .whereRaw(`twin."importPath" = ??."importPath"`, [legacyAlias])
    .where("twin.isPinned", true)
    .select(knex.raw("1"));

const findLegacyImportsWithoutTwin = async (knex: Knex) =>
  (await knex(`${TableName.SecretImport} as legacy`)
    .join(`${TableName.SecretFolder} as destinationFolder`, "destinationFolder.id", "legacy.folderId")
    .join(`${TableName.Environment} as destinationEnv`, "destinationEnv.id", "destinationFolder.envId")
    .join(`${TableName.Environment} as sourceEnv`, "sourceEnv.id", "legacy.importEnv")
    .join(`${TableName.Project} as project`, "project.id", "destinationEnv.projectId")
    .where("legacy.isReplication", true)
    .where("legacy.isPinned", false)
    .where(isNotReserved("legacy.isReserved"))
    .whereNotExists(twinOf(knex, "legacy"))
    .orderBy([{ column: "legacy.folderId" }, { column: "legacy.position" }])
    .select(
      "legacy.id",
      "legacy.folderId",
      "legacy.importEnv",
      "legacy.importPath",
      knex.ref("project.id").as("projectId"),
      knex.ref("project.version").as("projectVersion"),
      knex.ref("sourceEnv.projectId").as("sourceProjectId"),
      knex.raw(
        `(project."deleteAfter" IS NOT NULL OR "destinationEnv"."deleteAfter" IS NOT NULL OR "sourceEnv"."deleteAfter" IS NOT NULL) AS "isPendingDeletion"`
      )
    )) as TLegacyImportRow[];

const findFolderIdByPath = async (tx: Knex, envId: string, secretPath: string) => {
  let folder = (await tx(TableName.SecretFolder)
    .where({ envId, name: ROOT_FOLDER_NAME })
    .whereNull("parentId")
    .first("id")) as { id: string } | undefined;
  for (const name of secretPath.split("/").filter(Boolean)) {
    if (!folder) return undefined;
    folder = (await tx(TableName.SecretFolder)
      .where({ envId, parentId: folder.id, name })
      .where(isNotReserved("isReserved"))
      .first("id")) as { id: string } | undefined;
  }
  return folder?.id;
};

const findReservedCopies = async (tx: Knex, reservedFolderId: string): Promise<TReservedCopy[]> => {
  const copies = (await tx(TableName.SecretV2)
    .where({ folderId: reservedFolderId, type: SHARED_SECRET_TYPE })
    .select("id", "key", "encryptedValue")) as { id: string; key: string; encryptedValue: Buffer | null }[];

  const parentVersionIdsByCopyId = new Map<string, string[]>();
  let frontier: { copyId: string; versionId: string }[] = [];
  for (const copyIds of chunk(copies.map(({ id }) => id))) {
    const latestVersions = (await tx(TableName.SecretVersionV2)
      .whereIn("secretId", copyIds)
      .where({ folderId: reservedFolderId })
      .distinctOn("secretId")
      .orderBy([
        { column: "secretId", order: "asc" },
        { column: "version", order: "desc" }
      ])
      .select("secretId", "parentVersionId")) as { secretId: string; parentVersionId: string | null }[];
    latestVersions.forEach(({ secretId, parentVersionId }) => {
      if (parentVersionId) frontier.push({ copyId: secretId, versionId: parentVersionId });
    });
  }

  for (let hop = 0; frontier.length && hop < MAX_PARENT_VERSION_HOPS; hop += 1) {
    const parents = new Map<string, { parentVersionId: string | null; isReserved: boolean | null }>();
    for (const versionIds of chunk(Array.from(new Set(frontier.map(({ versionId }) => versionId))))) {
      const rows = (await tx(`${TableName.SecretVersionV2} as version`)
        .leftJoin(`${TableName.SecretFolder} as folder`, "folder.id", "version.folderId")
        .whereIn("version.id", versionIds)
        .select("version.id", "version.parentVersionId", "folder.isReserved")) as {
        id: string;
        parentVersionId: string | null;
        isReserved: boolean | null;
      }[];
      rows.forEach(({ id, ...parent }) => parents.set(id, parent));
    }
    const nextFrontier: typeof frontier = [];
    frontier.forEach(({ copyId, versionId }) => {
      parentVersionIdsByCopyId.set(copyId, [...(parentVersionIdsByCopyId.get(copyId) ?? []), versionId]);
      const parent = parents.get(versionId);
      if (parent?.isReserved && parent.parentVersionId) {
        nextFrontier.push({ copyId, versionId: parent.parentVersionId });
      }
    });
    frontier = nextFrontier;
  }

  return copies.map(({ id, key, encryptedValue }) => ({
    key,
    encryptedValue,
    parentVersionIds: parentVersionIdsByCopyId.get(id) ?? []
  }));
};

const findSourceCandidates = async (tx: Knex, sourceFolderId: string, keys: string[]) => {
  const liveOwnSecrets = (await tx(`${TableName.SecretVersionV2} as version`)
    .join(`${TableName.SecretV2} as secret`, "secret.id", "version.secretId")
    .where("version.folderId", sourceFolderId)
    .where("version.type", SHARED_SECRET_TYPE)
    .whereNull("version.userId")
    .distinctOn("version.secretId")
    .orderBy([
      { column: "version.secretId", order: "asc" },
      { column: "version.version", order: "desc" }
    ])
    .select("version.secretId", "version.key")) as { secretId: string; key: string }[];

  const importedPins = (await tx(`${TableName.SecretImportVersion} as pin`)
    .join(`${TableName.SecretImport} as sourceImport`, "sourceImport.id", "pin.secretImportId")
    .join(`${TableName.SecretVersionV2} as version`, "version.id", "pin.secretVersionId")
    .where("sourceImport.folderId", sourceFolderId)
    .whereNull("pin.deletedAt")
    .select("pin.secretId", "version.key", "version.version", "sourceImport.position")) as {
    secretId: string;
    key: string;
    version: number;
    position: number;
  }[];
  const pinnedVersionBySecretId = new Map<string, number>();
  importedPins.forEach(({ secretId, version }) => {
    pinnedVersionBySecretId.set(secretId, Math.max(version, pinnedVersionBySecretId.get(secretId) ?? 0));
  });

  const candidates: TPinCandidate[] = [];
  const candidateColumns = [
    tx.ref("version.id").as("secretVersionId"),
    "version.secretId",
    "version.key",
    "version.version",
    "version.encryptedValue"
  ];
  for (const keyChunk of chunk(keys)) {
    const ownVersions = (await tx(`${TableName.SecretVersionV2} as version`)
      .where("version.folderId", sourceFolderId)
      .where("version.type", SHARED_SECRET_TYPE)
      .whereNull("version.userId")
      .whereIn("version.key", keyChunk)
      .select(candidateColumns)) as TPinCandidate[];
    candidates.push(...ownVersions);
    for (const secretIds of chunk(Array.from(pinnedVersionBySecretId.keys()))) {
      const importedVersions = (await tx(`${TableName.SecretVersionV2} as version`)
        .whereIn("version.secretId", secretIds)
        .where("version.type", SHARED_SECRET_TYPE)
        .whereNull("version.userId")
        .whereIn("version.key", keyChunk)
        .select(candidateColumns)) as TPinCandidate[];
      candidates.push(
        ...importedVersions.filter(
          ({ secretId, version }) => version <= (pinnedVersionBySecretId.get(secretId) as number)
        )
      );
    }
  }

  const liveSourceSecrets: TLiveSourceSecret[] = [
    ...liveOwnSecrets,
    ...importedPins.map(({ secretId, key, position }) => ({ secretId, key, position }))
  ];
  return { candidates, liveSourceSecrets };
};

const convertImport = async (
  knex: Knex,
  legacy: TLegacyImportRow,
  pendingImportIds: Set<string>
): Promise<TConvertOutcome> =>
  knex.transaction(async (tx) => {
    await tx.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    await tx.raw(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`);
    await tx(TableName.SecretFolder).where({ id: legacy.folderId }).forUpdate().first("id");

    const current = (await tx(`${TableName.SecretImport} as legacy`)
      .where({ "legacy.id": legacy.id, "legacy.isReplication": true, "legacy.isPinned": false })
      .whereNotExists(twinOf(tx, "legacy"))
      .first("legacy.importEnv", "legacy.importPath")) as { importEnv: string; importPath: string } | undefined;
    if (!current || current.importEnv !== legacy.importEnv || current.importPath !== legacy.importPath) {
      return { status: "skipped", reason: PinTwinSkipReason.ImportChanged };
    }

    const reservedFolder = (await tx(TableName.SecretFolder)
      .where({
        parentId: legacy.folderId,
        name: `${RESERVED_REPLICATION_FOLDER_PREFIX}${legacy.id}`,
        isReserved: true
      })
      .first("id")) as { id: string } | undefined;
    if (!reservedFolder) return { status: "skipped", reason: PinTwinSkipReason.ReservedFolderMissing };

    const sourceFolderId = await findFolderIdByPath(tx, legacy.importEnv, legacy.importPath);
    if (sourceFolderId) {
      const sourceImports = (await tx(TableName.SecretImport)
        .where({ folderId: sourceFolderId })
        .where(isNotReserved("isReserved"))
        .select("id", "importEnv", "importPath", "isReplication", "isPinned")) as {
        id: string;
        importEnv: string;
        importPath: string;
        isReplication: boolean | null;
        isPinned: boolean;
      }[];
      const pinnedSources = new Set(
        sourceImports.filter(({ isPinned }) => isPinned).map((imp) => `${imp.importEnv}:${imp.importPath}`)
      );
      const directImport = sourceImports.find(({ isReplication, isPinned }) => !isReplication && !isPinned);
      if (directImport) {
        return {
          status: "skipped",
          reason: PinTwinSkipReason.UnpinnedImportInSource,
          detail: `sourceImportId=${directImport.id}`
        };
      }
      const legacyWithoutTwin = sourceImports.filter(
        (imp) => imp.isReplication && !imp.isPinned && !pinnedSources.has(`${imp.importEnv}:${imp.importPath}`)
      );
      if (legacyWithoutTwin.some(({ id }) => pendingImportIds.has(id) && id !== legacy.id)) {
        return { status: "deferred" };
      }
      if (legacyWithoutTwin.length) {
        return {
          status: "skipped",
          reason: PinTwinSkipReason.SourceImportNotConverted,
          detail: `sourceImportId=${legacyWithoutTwin[0].id}`
        };
      }
    }

    const copies = await findReservedCopies(tx, reservedFolder.id);
    const { candidates, liveSourceSecrets } = sourceFolderId
      ? await findSourceCandidates(
          tx,
          sourceFolderId,
          copies.map(({ key }) => key)
        )
      : { candidates: [], liveSourceSecrets: [] };
    const match = matchReservedCopiesToSourceVersions({ copies, candidates, liveSourceSecrets });
    if ("reason" in match) return { status: "skipped", reason: match.reason, detail: `key=${match.key}` };

    const lastPosition = (await tx(TableName.SecretImport)
      .where({ folderId: legacy.folderId })
      .max("position", { as: "position" })
      .first()) as { position: number | null } | undefined;
    const [twin] = (await tx(TableName.SecretImport)
      .insert({
        folderId: legacy.folderId,
        importEnv: legacy.importEnv,
        importPath: legacy.importPath,
        position: (lastPosition?.position ?? 0) + 1,
        isReplication: true,
        isPinned: true,
        isReserved: false,
        ignoreChangePolicy: false,
        isReplicationSuccess: true,
        replicationStatus: null,
        lastReplicated: new Date()
      })
      .returning("id")) as { id: string }[];
    for (const pins of chunk(match.pins)) {
      await tx(TableName.SecretImportVersion).insert(
        pins.map(({ secretId, secretVersionId }) => ({ secretImportId: twin.id, secretId, secretVersionId }))
      );
    }
    return { status: "converted", pinCount: match.pins.length };
  });

const getPrecheckSkipReason = (legacy: TLegacyImportRow) => {
  if (legacy.projectVersion !== PINNABLE_PROJECT_VERSION) return PinTwinSkipReason.ProjectNotV3;
  if (legacy.sourceProjectId !== legacy.projectId) return PinTwinSkipReason.CrossProjectSource;
  if (legacy.isPendingDeletion) return PinTwinSkipReason.PendingDeletion;
  return undefined;
};

type TPinTwinLogger = { info: (message: string) => void; warn: (message: string) => void };

export const createPinnedTwinsOfReplicatedImports = async (knex: Knex, logger: TPinTwinLogger, logPrefix: string) => {
  const legacyImports = await findLegacyImportsWithoutTwin(knex);
  const skippedCountByReason = new Map<PinTwinSkipReason, number>();
  let convertedCount = 0;

  const skip = (legacy: TLegacyImportRow, reason: PinTwinSkipReason, detail?: string) => {
    skippedCountByReason.set(reason, (skippedCountByReason.get(reason) ?? 0) + 1);
    logger.warn(
      `${logPrefix}: replicated import left without a pinned twin [importId=${legacy.id}] [projectId=${legacy.projectId}] [reason=${reason}]${detail ? ` [${detail}]` : ""}`
    );
  };

  let pending: TLegacyImportRow[] = [];
  legacyImports.forEach((legacy) => {
    const reason = getPrecheckSkipReason(legacy);
    if (reason) skip(legacy, reason);
    else pending.push(legacy);
  });

  while (pending.length) {
    const pendingImportIds = new Set(pending.map(({ id }) => id));
    const deferred: TLegacyImportRow[] = [];
    for (const legacy of pending) {
      let outcome: TConvertOutcome;
      try {
        outcome = await convertImport(knex, legacy, pendingImportIds);
      } catch (error) {
        const isLockTimeout = (error as { code?: string })?.code === LOCK_NOT_AVAILABLE_CODE;
        outcome = {
          status: "skipped",
          reason: isLockTimeout ? PinTwinSkipReason.DestinationFolderBusy : PinTwinSkipReason.Error,
          detail: isLockTimeout ? undefined : `error=${error instanceof Error ? error.message : String(error)}`
        };
      }
      if (outcome.status === "deferred") {
        deferred.push(legacy);
      } else {
        pendingImportIds.delete(legacy.id);
        if (outcome.status === "converted") convertedCount += 1;
        else skip(legacy, outcome.reason, outcome.detail);
      }
    }
    if (deferred.length === pending.length) {
      deferred.forEach((legacy) => skip(legacy, PinTwinSkipReason.SourceImportNotConverted));
      break;
    }
    pending = deferred;
  }

  const skippedSummary = Array.from(skippedCountByReason.entries())
    .map(([reason, count]) => `${reason}=${count}`)
    .join(", ");
  logger.info(
    `${logPrefix}: created pinned twins for ${convertedCount} of ${legacyImports.length} replicated imports${skippedSummary ? `, skipped ${skippedSummary}` : ""}`
  );
  return { convertedCount, skippedCountByReason };
};

export const removePinnedTwinsOfReplicatedImports = async (knex: Knex) => {
  const twins = (await knex(`${TableName.SecretImport} as twin`)
    .where("twin.isPinned", true)
    .whereExists(
      knex(`${TableName.SecretImport} as legacy`)
        .whereRaw(`legacy."folderId" = twin."folderId"`)
        .whereRaw(`legacy."importEnv" = twin."importEnv"`)
        .whereRaw(`legacy."importPath" = twin."importPath"`)
        .where("legacy.isReplication", true)
        .where("legacy.isPinned", false)
        .select(knex.raw("1"))
    )
    .select("twin.id", "twin.folderId")) as { id: string; folderId: string }[];

  for (const twin of twins) {
    await knex.transaction(async (tx) => {
      await tx.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
      await tx(TableName.SecretFolder).where({ id: twin.folderId }).forUpdate().first("id");
      const [deleted] = (await tx(TableName.SecretImport).where({ id: twin.id }).delete().returning("position")) as {
        position: number;
      }[];
      if (!deleted) return;
      await tx(TableName.SecretImport)
        .where({ folderId: twin.folderId })
        .where("position", ">", deleted.position)
        .decrement("position", 1);
    });
  }
  return twins.length;
};
