import { Knex } from "knex";
import RE2 from "re2";

import { SecretType, TSecretImports, TSecrets, TSecretsV2 } from "@app/db/schemas";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { generateCacheKeyFromData } from "@app/lib/crypto/cache";
import { ConflictError, throwIfAnySettledClientClosed, throwIfClientDisconnected } from "@app/lib/errors";
import { canonicalizeSecretPath, groupBy, unique } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { ResourceLimit, TResourceLimits } from "@app/lib/resource-limits";

import { TOrgDALFactory } from "../org/org-dal";
import { TProjectFolderGrantDALFactory } from "../project-folder-grant/project-folder-grant-dal";
import { ResourceMetadataWithEncryptionDTO } from "../resource-metadata/resource-metadata-schema";
import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretImportVersionServiceFactory } from "../secret-import-version/secret-import-version-service";
import { TUnpinnedImport } from "../secret-import-version/secret-import-version-types";
import { throwIfAnySettledExpansionTooLarge } from "../secret-v2-bridge/secret-reference-fns";
import { TSecretV2BridgeDALFactory } from "../secret-v2-bridge/secret-v2-bridge-dal";
import { TSecretDALFactory } from "../secret/secret-dal";
import { INFISICAL_SECRET_VALUE_HIDDEN_MASK } from "../secret/secret-fns";
import { PersonalOverridesBehavior, SecretsOrderBy } from "../secret/secret-types";
import { TSecretImportDALFactory } from "./secret-import-dal";
import { SecretImportModifiedEventV1 } from "./secret-import-events";
import {
  TDirectImportPinSlot,
  TFnAddPinnedImportSecrets,
  TFnAddUnpinnedImportSecretsInPinnedChains,
  TPinnedSecretList
} from "./secret-import-types";

type TSecretImportSecrets = {
  secretPath: string;
  environment: string;
  environmentInfo: {
    id: string;
    slug: string;
    name: string;
  };
  folderId: string | undefined;
  importFolderId: string;
  secrets: (TSecrets & { workspace: string; environment: string; _id: string })[];
};

export type TSecretImportSecretsV2 = {
  secretPath: string;
  environment: string;
  accessScope: {
    environment: string;
    secretPath: string;
  };
  environmentInfo: {
    id: string;
    slug: string;
    name: string;
  };
  id: string;
  importId: string;
  folderId: string | undefined;
  importFolderId: string;
  crossProjectImport: boolean;
  secrets: (TSecretsV2 & {
    secretTags: {
      slug: string;
      name: string;
      color?: string | null;
      id: string;
    }[];
    workspace: string;
    environment: string;
    _id: string;
    secretKey: string;
    // akhilmhdh: yes i know you can put ?.
    // But for somereason ts consider ? and undefined explicit as different just ts things
    secretValue: string;
    secretValueHidden: boolean;
    secretComment: string;
    secretMetadata?: ResourceMetadataWithEncryptionDTO;
  })[];
};

export const LEVEL_BREAK = 10;

export const emitSecretImportModified = (
  eventEmitter: TEventEmitter,
  event: Parameters<typeof SecretImportModifiedEventV1.build>[0],
  tx: Knex
) => eventEmitter.emit([SecretImportModifiedEventV1.build(event)], tx);

export const assertImportsPerFolderWithinLimit = async (
  {
    resourceLimits,
    secretImportDAL
  }: { resourceLimits: TResourceLimits; secretImportDAL: Pick<TSecretImportDALFactory, "countByFolderId"> },
  { folderId, folderPath }: { folderId: string; folderPath: string },
  tx: Knex
) => {
  if (resourceLimits.max(ResourceLimit.ImportsPerFolder) === null) return;
  resourceLimits.assertWithin({
    limit: ResourceLimit.ImportsPerFolder,
    used: await secretImportDAL.countByFolderId(folderId, tx),
    describe: (max) =>
      `Folder '${folderPath}' already has the maximum of ${max} secret imports. Remove imports you no longer use before adding another.`
  });
};

export const toImportedSecretFields = (
  item: {
    id: string;
    key: string;
    encryptedValue?: Buffer | null;
    encryptedComment?: Buffer | null;
    tags: TSecretImportSecretsV2["secrets"][number]["secretTags"];
    secretMetadata: { key: string; value?: string | null; encryptedValue?: Buffer | null }[];
  },
  {
    decryptor,
    viewSecretValue,
    environment,
    secretPath
  }: { decryptor: (value?: Buffer | null) => string; viewSecretValue: boolean; environment: string; secretPath: string }
) => ({
  secretKey: item.key,
  secretMetadata: item.secretMetadata.map((metadata) => ({
    key: metadata.key,
    value: metadata.encryptedValue ? decryptor(metadata.encryptedValue) : metadata.value || "",
    isEncrypted: Boolean(metadata.encryptedValue)
  })),
  secretValue: viewSecretValue ? decryptor(item.encryptedValue) : INFISICAL_SECRET_VALUE_HIDDEN_MASK,
  secretValueHidden: !viewSecretValue,
  secretTags: item.tags,
  secretComment: decryptor(item.encryptedComment),
  environment,
  secretPath,
  workspace: "", // This field should not be used, it's only here to keep the older Python SDK versions backwards compatible with the new Postgres backend.
  _id: item.id // The old Python SDK depends on the _id field being returned. We return this to keep the older Python SDK versions backwards compatible with the new Postgres backend.
});

// A second import of the same source adds nothing the first does not. A direct and a replicated import of one source
// may coexist: replacing a direct import with a replicated one under a change policy adds the replicated import
// before the direct one is removed. The folder lock serializes creates and repoints in the folder, so two concurrent
// requests cannot both pass; rows written before this rule stay as they are.
export const assertSourceNotImported = async (
  {
    folderDAL,
    secretImportDAL
  }: {
    folderDAL: Pick<TSecretFolderDALFactory, "lockFoldersForUpdate">;
    secretImportDAL: Pick<TSecretImportDALFactory, "findIncludingExpired">;
  },
  {
    folderId,
    folderPath,
    sourceEnv,
    sourcePath,
    isReplication,
    excludeImportId
  }: {
    folderId: string;
    folderPath: string;
    sourceEnv: { id: string; slug: string };
    sourcePath: string;
    isReplication: boolean;
    excludeImportId?: string;
  },
  tx: Knex
) => {
  await folderDAL.lockFoldersForUpdate([folderId], tx);
  const canonicalSourcePath = canonicalizeSecretPath(sourcePath);
  const imports = await secretImportDAL.findIncludingExpired(folderId, tx);
  const duplicate = imports.some(
    (imp) =>
      !imp.isReserved &&
      imp.id !== excludeImportId &&
      Boolean(imp.isReplication) === isReplication &&
      imp.importEnv === sourceEnv.id &&
      canonicalizeSecretPath(imp.importPath) === canonicalSourcePath
  );
  if (duplicate) {
    throw new ConflictError({
      message: `Folder '${folderPath}' already ${isReplication ? "replicates" : "imports"} secrets from '${canonicalSourcePath}' in environment '${sourceEnv.slug}'. Use the existing import instead of adding another.`
    });
  }
};
const getImportUniqKey = (envSlug: string, path: string) => `${envSlug}=${path}`;
const RESERVED_IMPORT_REGEX = new RE2("/__reserve_replication_([a-f0-9-]{36})");

/**
 * Processes reserved imports by resolving them to their replication source.
 */
export const processReservedImports = async <
  T extends {
    isReserved?: boolean | null;
    importPath: string;
    importEnv: { id: string; slug: string; name: string };
    folderId: string;
  }
>(
  imports: T[],
  secretImportDAL: Pick<TSecretImportDALFactory, "findByIds">
): Promise<(T & { replicationImportId?: string })[]> => {
  const reservedImportIds: string[] = [];

  imports.forEach((secretImport) => {
    if (secretImport.isReserved) {
      const reservedMatch = RESERVED_IMPORT_REGEX.exec(secretImport.importPath);
      if (reservedMatch) {
        const referencedImportId = reservedMatch[1];
        reservedImportIds.push(referencedImportId);
      }
    }
  });

  if (reservedImportIds.length === 0) {
    return imports;
  }

  try {
    const importDetailsMap = new Map<
      string,
      { importPath: string; importEnv: { id: string; slug: string; name: string } }
    >();

    const referencedImports = await secretImportDAL.findByIds(reservedImportIds);
    referencedImports.forEach((referencedImport) => {
      importDetailsMap.set(referencedImport.id, {
        importPath: referencedImport.importPath,
        importEnv: referencedImport.importEnv
      });
    });

    return imports.map((secretImport) => {
      if (secretImport.isReserved) {
        const reservedMatch = RESERVED_IMPORT_REGEX.exec(secretImport.importPath);
        if (reservedMatch) {
          const referencedImportId = reservedMatch[1];
          const referencedDetails = importDetailsMap.get(referencedImportId);

          if (referencedDetails) {
            return {
              ...secretImport,
              importPath: referencedDetails.importPath,
              importEnv: referencedDetails.importEnv,
              replicationImportId: referencedImportId
            };
          }
        }
      }
      return secretImport;
    });
  } catch (error) {
    return imports;
  }
};

export const countImportedSecrets = (imports: { secrets: unknown[] }[]) =>
  imports.reduce((count, { secrets }) => count + secrets.length, 0);

export const getImportedSecretsSizeKey = (
  kind: "imports" | "imports-raw" | "secret-by-name",
  { projectId, environment, secretPath }: { projectId: string; environment: string; secretPath: string }
) => `${projectId}:${generateCacheKeyFromData({ kind, environment, secretPath })}`;

export const fnSecretsFromImports = async ({
  allowedImports: possibleCyclicImports,
  folderDAL,
  secretDAL,
  secretImportDAL,
  depth = 0,
  cyclicDetector = new Set(),
  abortSignal,
  onSecretsLoaded
}: {
  allowedImports: (Omit<TSecretImports, "importEnv"> & {
    importEnv: { id: string; slug: string; name: string };
  })[];
  folderDAL: Pick<TSecretFolderDALFactory, "findByManySecretPath">;
  secretDAL: Pick<TSecretDALFactory, "find">;
  secretImportDAL: Pick<TSecretImportDALFactory, "findByFolderIds">;
  depth?: number;
  cyclicDetector?: Set<string>;
  abortSignal?: AbortSignal;
  onSecretsLoaded?: (loadedSecretCount: number) => void;
}) => {
  // avoid going more than a depth
  if (depth >= LEVEL_BREAK) return [];
  throwIfClientDisconnected(abortSignal);

  const allowedImports = possibleCyclicImports.filter(
    ({ importPath, importEnv }) => !cyclicDetector.has(getImportUniqKey(importEnv.slug, importPath))
  );

  // Deduplicate imports with same (env, path) within this batch
  const seenInBatch = new Set<string>();
  const uniqueImports = allowedImports.filter(({ importPath, importEnv }) => {
    const key = getImportUniqKey(importEnv.slug, importPath);
    if (seenInBatch.has(key)) return false;
    seenInBatch.add(key);
    return true;
  });

  const importedFolders = (
    await folderDAL.findByManySecretPath(
      uniqueImports.map(({ importEnv, importPath }) => ({
        envId: importEnv.id,
        secretPath: importPath
      }))
    )
  ).filter(Boolean); // remove undefined ones
  if (!importedFolders.length) {
    return [];
  }

  const importedFolderIds = importedFolders.map((el) => el?.id) as string[];
  const importedFolderGroupBySourceImport = groupBy(importedFolders, (i) => `${i?.envId}-${i?.path}`);
  const importedSecrets = await secretDAL.find(
    {
      $in: { folderId: importedFolderIds },
      type: SecretType.Shared
    },
    {
      sort: [["id", "asc"]]
    }
  );
  onSecretsLoaded?.(importedSecrets.length);

  const importedSecretsGroupByFolderId = groupBy(importedSecrets, (i) => i.folderId);

  uniqueImports.forEach(({ importPath, importEnv }) => {
    cyclicDetector.add(getImportUniqKey(importEnv.slug, importPath));
  });
  // now we need to check recursively deeper imports made inside other imports
  // we go level wise meaning we take all imports of a tree level and then go deeper ones level by level
  const deeperImports = await secretImportDAL.findByFolderIds(importedFolderIds);
  let secretsFromDeeperImports: TSecretImportSecrets[] = [];
  if (deeperImports.length) {
    secretsFromDeeperImports = await fnSecretsFromImports({
      allowedImports: deeperImports.filter(({ isReplication }) => !isReplication),
      secretImportDAL,
      folderDAL,
      secretDAL,
      depth: depth + 1,
      cyclicDetector,
      abortSignal,
      onSecretsLoaded: (deeperSecretCount) => onSecretsLoaded?.(importedSecrets.length + deeperSecretCount)
    });
  }
  const secretsFromdeeperImportGroupedByFolderId = groupBy(secretsFromDeeperImports, (i) => i.importFolderId);

  const secrets = uniqueImports.map(({ importPath, importEnv, id, folderId }, i) => {
    const sourceImportFolder = importedFolderGroupBySourceImport?.[`${importEnv.id}-${importPath}`]?.[0];
    const folderDeeperImportSecrets =
      secretsFromdeeperImportGroupedByFolderId?.[sourceImportFolder?.id || ""]?.[0]?.secrets || [];

    return {
      secretPath: importPath,
      environment: importEnv.slug,
      environmentInfo: importEnv,
      folderId: importedFolders?.[i]?.id,
      id,
      importFolderId: folderId,
      // this will ensure for cases when secrets are empty. Could be due to missing folder for a path or when emtpy secrets inside a given path
      secrets: (importedSecretsGroupByFolderId?.[importedFolders?.[i]?.id as string] || [])
        .map((item) => ({
          ...item,
          environment: importEnv.slug,
          workspace: "", // This field should not be used, it's only here to keep the older Python SDK versions backwards compatible with the new Postgres backend.
          _id: item.id // The old Python SDK depends on the _id field being returned. We return this to keep the older Python SDK versions backwards compatible with the new Postgres backend.
        }))
        .concat(folderDeeperImportSecrets)
    };
  });

  return secrets;
};

const addPinnedImportSecrets = async ({
  processedImports,
  rootSecretImports,
  folderIds,
  directImportPinSlots,
  secretImportVersionService,
  importAccessScopeByFolderId,
  ...pinnedReadOptions
}: TFnAddPinnedImportSecrets) => {
  const readFolderIds = new Set(folderIds);
  const getReadSecretPath = (importFolderId: string) =>
    importAccessScopeByFolderId?.get(importFolderId)?.secretPath ?? "";
  const pinSlotsBySourceFolderId = groupBy(directImportPinSlots, (slot) => slot.sourceFolderId);
  const pinnedImports = await secretImportVersionService.getSecretsFromPinnedImports({
    ...pinnedReadOptions,
    importAccessScopeByFolderId,
    folderIds: unique([...readFolderIds, ...Object.keys(pinSlotsBySourceFolderId)])
  });

  const positionByImportId = new Map(rootSecretImports.map(({ id, position }) => [id, position]));
  const pinnedSecretLists: TPinnedSecretList[] = [];
  pinnedImports.forEach(({ position, ...pinnedImport }) => {
    const pinnedList = {
      secretImportId: pinnedImport.id,
      importFolderId: pinnedImport.importFolderId,
      pinnedSourceFolderId: pinnedImport.folderId
    };
    pinSlotsBySourceFolderId[pinnedImport.importFolderId]?.forEach(({ secrets, secretPath }) => {
      secrets.push(...pinnedImport.secrets.map((pinnedSecret) => ({ ...pinnedSecret, secretPath })));
      pinnedSecretLists.push({ ...pinnedList, secrets, secretPath });
    });
    if (readFolderIds.has(pinnedImport.importFolderId)) {
      positionByImportId.set(pinnedImport.id, position);
      processedImports.push(pinnedImport);
      pinnedSecretLists.push({
        ...pinnedList,
        secrets: pinnedImport.secrets,
        secretPath: getReadSecretPath(pinnedImport.importFolderId)
      });
    }
  });
  processedImports.sort((a, b) => (positionByImportId.get(a.id) ?? 0) - (positionByImportId.get(b.id) ?? 0));

  return pinnedSecretLists;
};

// TODO: remove once direct imports are converted to pinned imports, together with its call and the
// `resolveUnpinnedImportsInPinnedChains` parameter of fnSecretsV2FromImports. Until then a pinned import can sit over a
// folder, or a chain of pinned imports, that holds imports that are not pinned. Their secrets are not in the pins, so
// they are resolved live here and added after the pinned secrets, like the nested imports of a direct import.
const addUnpinnedImportSecretsInPinnedChains = async ({
  pinnedSecretLists,
  projectId,
  secretImportVersionService,
  resolveUnpinnedImports
}: TFnAddUnpinnedImportSecretsInPinnedChains) => {
  if (!pinnedSecretLists.length || !projectId) return;
  const unpinnedImportsBySourceFolderId = await secretImportVersionService.findUnpinnedImportsInPinnedChains(
    unique(pinnedSecretLists.flatMap(({ pinnedSourceFolderId }) => pinnedSourceFolderId ?? []))
  );
  if (!Object.keys(unpinnedImportsBySourceFolderId).length) return;

  // TODO: goes away with this function once direct imports are converted to pinned imports. A pinned import whose
  // folder is under a change policy serves its pins alone, since a live value would change there with no request. So
  // with prod (under a policy) pinning staging, and staging importing dev directly, prod never serves dev's secrets and
  // no change request lists them, until the import of dev is pinned and they chain into prod's pins.
  const heldImports = await secretImportVersionService.findImportsHeldByChangePolicy(
    unique(pinnedSecretLists, ({ secretImportId }) => secretImportId).map(({ secretImportId, importFolderId }) => ({
      id: secretImportId,
      folderId: importFolderId,
      ignoreChangePolicy: false
    })),
    { projectId, actor: ActorType.USER }
  );
  const liveSecretLists = pinnedSecretLists.filter(({ secretImportId }) => !heldImports.has(secretImportId));
  const getUnpinnedImportKey = ({ importEnv, importPath }: TUnpinnedImport) =>
    getImportUniqKey(importEnv.slug, importPath);
  const unpinnedImports = unique(
    liveSecretLists.flatMap(
      ({ pinnedSourceFolderId }) => unpinnedImportsBySourceFolderId[pinnedSourceFolderId ?? ""] ?? []
    ),
    getUnpinnedImportKey
  );
  if (!unpinnedImports.length) return;

  const resolvedUnpinnedImports = await resolveUnpinnedImports(unpinnedImports);
  const unpinnedImportKeyById = new Map(unpinnedImports.map((imp) => [imp.id, getUnpinnedImportKey(imp)]));
  const resolvedSecretsByImportKey = new Map(
    resolvedUnpinnedImports.map(({ id, secrets }) => [unpinnedImportKeyById.get(id), secrets])
  );
  liveSecretLists.forEach(({ pinnedSourceFolderId, secrets, secretPath }) => {
    (unpinnedImportsBySourceFolderId[pinnedSourceFolderId ?? ""] ?? []).forEach((unpinnedImport) => {
      const resolvedSecrets = resolvedSecretsByImportKey.get(getUnpinnedImportKey(unpinnedImport)) ?? [];
      const servedKeys = new Set(secrets.map(({ key }) => key));
      const newSecrets = unique(
        resolvedSecrets.filter(({ key }) => !servedKeys.has(key)),
        ({ type, key }) => `${type}:${key}`
      );
      secrets.push(...newSecrets.map((newSecret) => ({ ...newSecret, secretPath })));
    });
  });
};

/* eslint-disable no-await-in-loop, no-continue */
export const fnSecretsV2FromImports = async ({
  secretImports: rootSecretImports,
  folderDAL,
  secretDAL,
  secretImportDAL,
  decryptor,
  expandSecretReferences,
  hasSecretAccess,
  hasPinnedSecretValueAccess,
  importAccessScopeByFolderId,
  viewSecretValue,
  userId,
  personalOverridesBehavior,
  projectId,
  projectFolderGrantDAL,
  kmsDataKeyService,
  actorOrgId,
  orgDAL,
  abortSignal,
  onSecretsLoaded,
  secretImportVersionService,
  folderIds,
  resolveUnpinnedImportsInPinnedChains = true
}: {
  secretImports: (Omit<TSecretImports, "importEnv"> & {
    importEnv: { id: string; slug: string; name: string; projectId?: string };
  })[];
  secretImportVersionService?: Pick<
    TSecretImportVersionServiceFactory,
    "getSecretsFromPinnedImports" | "findUnpinnedImportsInPinnedChains" | "findImportsHeldByChangePolicy"
  >;
  folderIds?: string[];
  resolveUnpinnedImportsInPinnedChains?: boolean;
  folderDAL: Pick<TSecretFolderDALFactory, "findByManySecretPath">;
  viewSecretValue: boolean;
  secretDAL: Pick<TSecretV2BridgeDALFactory, "find" | "findByFolderIds">;
  secretImportDAL: Pick<TSecretImportDALFactory, "findByFolderIds" | "findByIds">;
  orgDAL: Pick<TOrgDALFactory, "findOrgById">;
  decryptor: (value?: Buffer | null) => string;
  expandSecretReferences?: (inputSecret: {
    value?: string;
    skipMultilineEncoding?: boolean | null;
    secretPath: string;
    environment: string;
    secretKey: string;
  }) => Promise<string | undefined>;
  hasSecretAccess: (environment: string, secretPath: string, secretName: string, secretTagSlugs: string[]) => boolean;
  hasPinnedSecretValueAccess?: (
    environment: string,
    secretPath: string,
    secretName: string,
    secretTagSlugs: string[]
  ) => boolean;
  importAccessScopeByFolderId?: Map<string, { environment: string; secretPath: string }>;
  userId?: string;
  personalOverridesBehavior?: PersonalOverridesBehavior;
  projectId?: string;
  projectFolderGrantDAL?: Pick<TProjectFolderGrantDALFactory, "find">;
  kmsDataKeyService: TKmsDataKeyService;
  actorOrgId: string;
  abortSignal?: AbortSignal;
  // Called with the running total of rows loaded, after each import level loads and before it is decrypted
  onSecretsLoaded?: (loadedSecretCount: number) => void;
}): Promise<TSecretImportSecretsV2[]> => {
  const cyclicDetector = new Set();
  let loadedSecretCount = 0;
  // Cache decryptors per source project to avoid redundant KMS calls across loop iterations
  const projectDecryptors = new Map<string, (value?: Buffer | null) => string>();
  const getProjectDecryptor = async (sourceProjectId: string) => {
    const { decryptor: sourceDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: sourceProjectId
    });
    return (value?: Buffer | null) => (value ? sourceDecryptor({ cipherTextBlob: value }).toString() : "");
  };
  const stack: {
    secretImports: typeof rootSecretImports;
    depth: number;
    rootImportedSecrets?: TSecretImportSecretsV2["secrets"];
    inheritedSecretPath?: string;
  }[] = [{ secretImports: rootSecretImports, depth: 0 }];

  const processedImports: TSecretImportSecretsV2[] = [];
  const directImportPinSlots: TDirectImportPinSlot[] = [];

  // `find` returns `projectId` and `findByFolderIds` does not. Imports never read it, so a common
  // base type without it lets either result be assigned without unsafe casts.
  type TImportedSecret = Omit<Awaited<ReturnType<typeof secretDAL.find>>[number], "projectId">;

  while (stack.length) {
    throwIfClientDisconnected(abortSignal);
    const { secretImports, depth, rootImportedSecrets, inheritedSecretPath } = stack.pop()!;

    if (depth > LEVEL_BREAK) continue;
    const sanitizedImports = secretImports.filter(
      ({ importPath, importEnv }) => !cyclicDetector.has(getImportUniqKey(importEnv.slug, importPath))
    );

    if (!sanitizedImports.length) continue;

    // Deduplicate imports with same (env, path) within this batch
    const seenInBatch = new Set<string>();
    const uniqueImports = sanitizedImports.filter(({ importPath, importEnv }) => {
      const key = getImportUniqKey(importEnv.slug, importPath);
      if (seenInBatch.has(key)) return false;
      seenInBatch.add(key);
      return true;
    });

    const importedFolders = await folderDAL.findByManySecretPath(
      uniqueImports.map(({ importEnv, importPath }) => ({
        envId: importEnv.id,
        secretPath: importPath
      }))
    );
    if (!importedFolders.length) continue;

    const importedFolderIds = importedFolders.filter(Boolean).map((el) => el?.id) as string[];

    if (!importedFolderIds.length) continue;

    const importedFolderGroupBySourceImport = groupBy(importedFolders, (i) => `${i?.envId}-${i?.path}`);

    const shouldIncludePersonal =
      userId &&
      (personalOverridesBehavior === PersonalOverridesBehavior.Priority ||
        personalOverridesBehavior === PersonalOverridesBehavior.IncludeAll);

    let importedSecrets: TImportedSecret[];

    if (shouldIncludePersonal) {
      const allSecrets = await secretDAL.findByFolderIds({
        folderIds: importedFolderIds,
        userId,
        filters: { orderBy: SecretsOrderBy.Name }
      });

      if (personalOverridesBehavior === PersonalOverridesBehavior.Priority) {
        // Personal overrides replace shared secrets with the same key per folder
        const secretMap = new Map<string, (typeof allSecrets)[number]>();
        allSecrets.forEach((el) => {
          const key = `${el.key}-${el.folderId}`;
          const existing = secretMap.get(key);
          if (!existing) {
            secretMap.set(key, el);
          } else if (el.type === SecretType.Personal) {
            secretMap.set(key, el);
          }
        });
        importedSecrets = Array.from(secretMap.values()).sort((a, b) => a.key.localeCompare(b.key));
      } else {
        importedSecrets = allSecrets;
      }
    } else {
      importedSecrets = await secretDAL.find(
        {
          $in: { folderId: importedFolderIds },
          type: SecretType.Shared
        },
        {
          sort: [["key", "asc"]]
        }
      );
    }

    loadedSecretCount += importedSecrets.length;
    onSecretsLoaded?.(loadedSecretCount);

    const importedSecretsGroupByFolderId = groupBy(importedSecrets, (i) => i.folderId);

    const processedBatchImports = await processReservedImports(uniqueImports, secretImportDAL);

    processedBatchImports.forEach(({ importPath, importEnv }) => {
      cyclicDetector.add(getImportUniqKey(importEnv.slug, importPath));
    });

    // Batch-check ProjectFolderGrants for cross-project imports in this batch.
    // Reserved (replication) imports are excluded: their secrets are already
    // stored locally and encrypted with the target project's key.
    const grantedFolderIds = new Set<string>();
    const org = await orgDAL.findOrgById(actorOrgId);
    const crossProjectAllowed = org?.allowCrossProjectSecretSharing ?? false;
    if (projectId && projectFolderGrantDAL && crossProjectAllowed) {
      const crossProjectItems: { sourceFolderId: string; sourceProjectId: string }[] = [];
      for (const { importPath, importEnv, isReserved } of processedBatchImports) {
        if (!isReserved && importEnv.projectId && importEnv.projectId !== projectId) {
          const sourceFolder = importedFolderGroupBySourceImport[`${importEnv.id}-${importPath}`]?.[0];
          if (sourceFolder?.id) {
            crossProjectItems.push({ sourceFolderId: sourceFolder.id, sourceProjectId: importEnv.projectId });
          }
        }
      }

      if (crossProjectItems.length > 0) {
        const grants = await projectFolderGrantDAL.find({
          $in: { sourceFolderId: crossProjectItems.map((c) => c.sourceFolderId) },
          targetProjectId: projectId
        });
        grants.forEach((g) => grantedFolderIds.add(g.sourceFolderId));

        const projectIdsNeeded = new Set(
          crossProjectItems.filter((c) => grantedFolderIds.has(c.sourceFolderId)).map((c) => c.sourceProjectId)
        );
        for (const sourceProjectId of projectIdsNeeded) {
          if (!projectDecryptors.has(sourceProjectId)) {
            projectDecryptors.set(sourceProjectId, await getProjectDecryptor(sourceProjectId));
          }
        }
      }
    }

    // now we need to check recursively deeper imports made inside other imports
    // we go level wise meaning we take all imports of a tree level and then go deeper ones level by level
    const deeperImports = await secretImportDAL.findByFolderIds(importedFolderIds);
    const deeperImportsGroupByFolderId = groupBy(deeperImports, (i) => i.folderId);

    processedBatchImports.forEach(({ importPath, importEnv, id, folderId, isReserved, replicationImportId }, i) => {
      const sourceImportFolder = importedFolderGroupBySourceImport[`${importEnv.id}-${importPath}`]?.[0];

      const isCrossProject =
        !isReserved && Boolean(projectId && importEnv.projectId && importEnv.projectId !== projectId);
      const accessScope =
        isCrossProject && importAccessScopeByFolderId?.get(folderId)
          ? importAccessScopeByFolderId.get(folderId)!
          : { environment: importEnv.slug, secretPath: importPath };
      const readSecretPath = importAccessScopeByFolderId?.get(folderId)?.secretPath ?? inheritedSecretPath ?? "";

      // Skip cross-project imports that have no corresponding ProjectFolderGrant
      if (isCrossProject && !grantedFolderIds.has(sourceImportFolder?.id || "")) {
        return;
      }

      // For cross-project imports, use the source project's decryptor when available
      const activeDecryptor =
        isCrossProject && importEnv.projectId && projectDecryptors.has(importEnv.projectId)
          ? projectDecryptors.get(importEnv.projectId)!
          : decryptor;

      const secretsWithDuplicate = (importedSecretsGroupByFolderId?.[importedFolders?.[i]?.id as string] || [])
        .filter((item) =>
          hasSecretAccess(
            accessScope.environment,
            accessScope.secretPath,
            item.key,
            item.tags.map((el) => el.slug)
          )
        )
        .map((item) => ({
          ...item,
          ...toImportedSecretFields(item, {
            decryptor: activeDecryptor,
            viewSecretValue,
            environment: importEnv.slug,
            secretPath: readSecretPath
          })
        }));

      const targetSecrets = rootImportedSecrets ?? secretsWithDuplicate;

      if (!isCrossProject && deeperImportsGroupByFolderId?.[sourceImportFolder?.id || ""]) {
        const deeperImportsForFolder = deeperImportsGroupByFolderId[sourceImportFolder?.id || ""];

        if (deeperImportsForFolder.length > 0) {
          const resolvedSecretPath = importAccessScopeByFolderId?.get(folderId)?.secretPath ?? inheritedSecretPath;
          stack.push({
            secretImports: deeperImportsForFolder,
            depth: depth + 1,
            rootImportedSecrets: targetSecrets,
            inheritedSecretPath: resolvedSecretPath
          });
        }
      }

      if (secretImportVersionService && !isCrossProject && sourceImportFolder?.id) {
        directImportPinSlots.push({
          sourceFolderId: sourceImportFolder.id,
          secrets: targetSecrets,
          secretPath: readSecretPath
        });
      }

      if (!rootImportedSecrets) {
        processedImports.push({
          secretPath: importPath,
          environment: importEnv.slug,
          accessScope,
          environmentInfo: importEnv,
          folderId: importedFolders?.[i]?.id,
          id,
          // The import the user sees: a replication import's values come through its reserved row, which reports
          // the same source environment and path as a regular import of that source.
          importId: replicationImportId ?? id,
          importFolderId: folderId,
          secrets: secretsWithDuplicate,
          crossProjectImport: isCrossProject
        });
      } else {
        rootImportedSecrets.push(...secretsWithDuplicate);
      }
    });
  }
  /* eslint-enable */
  if (secretImportVersionService) {
    const pinnedSecretLists = await addPinnedImportSecrets({
      processedImports,
      rootSecretImports,
      folderIds,
      directImportPinSlots,
      secretImportVersionService,
      decryptor,
      viewSecretValue,
      hasSecretAccess,
      hasSecretValueAccess: hasPinnedSecretValueAccess,
      importAccessScopeByFolderId,
      abortSignal,
      onSecretsLoaded: (pinnedSecretCount) => {
        loadedSecretCount += pinnedSecretCount;
        onSecretsLoaded?.(loadedSecretCount);
      }
    });
    if (resolveUnpinnedImportsInPinnedChains) {
      await addUnpinnedImportSecretsInPinnedChains({
        pinnedSecretLists,
        projectId,
        secretImportVersionService,
        resolveUnpinnedImports: (unpinnedImports) =>
          fnSecretsV2FromImports({
            secretImports: unpinnedImports,
            folderDAL,
            secretDAL,
            secretImportDAL,
            decryptor,
            hasSecretAccess,
            hasPinnedSecretValueAccess,
            importAccessScopeByFolderId,
            viewSecretValue,
            userId,
            personalOverridesBehavior,
            projectId,
            projectFolderGrantDAL,
            kmsDataKeyService,
            actorOrgId,
            orgDAL,
            abortSignal,
            onSecretsLoaded: (unpinnedSecretCount) => onSecretsLoaded?.(loadedSecretCount + unpinnedSecretCount),
            secretImportVersionService,
            resolveUnpinnedImportsInPinnedChains: false
          })
      });
    }
  }

  if (expandSecretReferences) {
    throwIfClientDisconnected(abortSignal);
    const settledImports = await Promise.allSettled(
      processedImports.map((processedImport) => {
        // eslint-disable-next-line
        processedImport.secrets = unique(processedImport.secrets, (i) => i.key);
        return Promise.allSettled(
          processedImport.secrets.map(async (decryptedSecret, index) => {
            if (decryptedSecret.secretValueHidden) return;

            const expandedSecretValue = await expandSecretReferences({
              value: decryptedSecret.secretValue,
              secretPath: processedImport.secretPath,
              environment: processedImport.environment,
              skipMultilineEncoding: decryptedSecret.skipMultilineEncoding,
              secretKey: decryptedSecret.secretKey
            });
            // eslint-disable-next-line no-param-reassign
            processedImport.secrets[index].secretValue = expandedSecretValue || "";
          })
        );
      })
    );
    const settledResults = settledImports.flatMap((outerResult) =>
      outerResult.status === "fulfilled" ? outerResult.value : [outerResult]
    );
    throwIfAnySettledClientClosed(settledResults);
    throwIfAnySettledExpansionTooLarge(settledResults);
  }

  return processedImports;
};
