import RE2 from "re2";

import { SecretType, TSecretImports, TSecrets, TSecretsV2 } from "@app/db/schemas";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { throwIfAnySettledClientClosed, throwIfClientDisconnected } from "@app/lib/errors";
import { groupBy, unique } from "@app/lib/fn";

import { TOrgDALFactory } from "../org/org-dal";
import { TProjectFolderGrantDALFactory } from "../project-folder-grant/project-folder-grant-dal";
import { ResourceMetadataWithEncryptionDTO } from "../resource-metadata/resource-metadata-schema";
import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { throwIfAnySettledExpansionTooLarge } from "../secret-v2-bridge/secret-reference-fns";
import { TSecretV2BridgeDALFactory } from "../secret-v2-bridge/secret-v2-bridge-dal";
import { TSecretDALFactory } from "../secret/secret-dal";
import { INFISICAL_SECRET_VALUE_HIDDEN_MASK } from "../secret/secret-fns";
import { PersonalOverridesBehavior, SecretsOrderBy } from "../secret/secret-types";
import { TSecretImportDALFactory } from "./secret-import-dal";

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
  secrets: (TSecrets & {
    workspace: string;
    environment: string;
    _id: string;
  })[];
};

type TSecretImportSecretsV2 = {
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
const normalizeSecretPath = (path?: string) => (!path || path === "/" ? "/" : path.replace(/\/+$/, "") || "/");
const getImportSourceKey = (envId: string, path: string) => `${envId}=${normalizeSecretPath(path)}`;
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
      {
        importPath: string;
        importEnv: { id: string; slug: string; name: string };
      }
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
export const fnSecretsFromImports = async ({
  allowedImports: possibleCyclicImports,
  folderDAL,
  secretDAL,
  secretImportDAL,
  depth = 0,
  cyclicDetector = new Set(),
  abortSignal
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
}) => {
  // avoid going more than a depth
  if (depth >= LEVEL_BREAK) return [];
  throwIfClientDisconnected(abortSignal);

  const allowedImports = possibleCyclicImports.filter(
    ({ importPath, importEnv }) =>
      !cyclicDetector.has(getImportSourceKey(importEnv.id, normalizeSecretPath(importPath)))
  );

  // Deduplicate identical imports for the same destination folder within this batch
  const seenInBatch = new Set<string>();
  const uniqueImports = allowedImports.filter(({ folderId, importPath, importEnv }) => {
    const key = `${folderId}=${getImportSourceKey(importEnv.id, normalizeSecretPath(importPath))}`;
    if (seenInBatch.has(key)) return false;
    seenInBatch.add(key);
    return true;
  });

  const uniqueSourcePaths = unique(
    uniqueImports.map(({ importEnv, importPath }) => ({
      envId: importEnv.id,
      secretPath: normalizeSecretPath(importPath)
    })),
    (item) => `${item.envId}-${item.secretPath}`
  );

  const rawImportedFolders = await folderDAL.findByManySecretPath(uniqueSourcePaths);
  const importedFolders = rawImportedFolders.filter((folder): folder is NonNullable<typeof folder> => Boolean(folder));
  if (!importedFolders.length) {
    return [];
  }

  const importedFolderIds = importedFolders.map((el) => el.id);
  const importedFolderGroupBySourceImport = groupBy(
    importedFolders,
    (i) => `${i.envId}-${normalizeSecretPath(i.path)}`
  );
  const importedSecrets = await secretDAL.find(
    {
      $in: { folderId: importedFolderIds },
      type: SecretType.Shared
    },
    {
      sort: [["id", "asc"]]
    }
  );

  const importedSecretsGroupByFolderId = groupBy(importedSecrets, (i) => i.folderId);

  // now we need to check recursively deeper imports made inside other imports
  // we go level wise meaning we take all imports of a tree level and then go deeper ones level by level
  const deeperImports = await secretImportDAL.findByFolderIds(importedFolderIds);
  let secretsFromDeeperImports: TSecretImportSecrets[] = [];
  if (deeperImports.length) {
    const nextCyclicDetector = new Set(cyclicDetector);
    uniqueImports.forEach(({ importPath, importEnv }) => {
      nextCyclicDetector.add(getImportSourceKey(importEnv.id, normalizeSecretPath(importPath)));
    });

    secretsFromDeeperImports = await fnSecretsFromImports({
      allowedImports: deeperImports.filter(({ isReplication }) => !isReplication),
      secretImportDAL,
      folderDAL,
      secretDAL,
      depth: depth + 1,
      cyclicDetector: nextCyclicDetector,
      abortSignal
    });
  }
  const secretsFromdeeperImportGroupedByFolderId = groupBy(secretsFromDeeperImports, (i) => i.importFolderId);

  const secrets = uniqueImports.map(({ importPath, importEnv, id, folderId }) => {
    const sourceImportFolder =
      importedFolderGroupBySourceImport?.[`${importEnv.id}-${normalizeSecretPath(importPath)}`]?.[0];
    const folderDeeperImportSecrets =
      secretsFromdeeperImportGroupedByFolderId?.[sourceImportFolder?.id || ""]?.[0]?.secrets || [];

    return {
      secretPath: importPath,
      environment: importEnv.slug,
      environmentInfo: importEnv,
      folderId: sourceImportFolder?.id,
      id,
      importFolderId: folderId,
      // this will ensure for cases when secrets are empty. Could be due to missing folder for a path or when emtpy secrets inside a given path
      secrets: (importedSecretsGroupByFolderId?.[sourceImportFolder?.id as string] || [])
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

/* eslint-disable no-await-in-loop, no-continue */
export const fnSecretsV2FromImports = async ({
  secretImports: rootSecretImports,
  folderDAL,
  secretDAL,
  secretImportDAL,
  decryptor,
  expandSecretReferences,
  hasSecretAccess,
  importAccessScopeByFolderId,
  viewSecretValue,
  userId,
  personalOverridesBehavior,
  projectId,
  projectFolderGrantDAL,
  kmsDataKeyService,
  actorOrgId,
  orgDAL,
  abortSignal
}: {
  secretImports: (Omit<TSecretImports, "importEnv"> & {
    importEnv: { id: string; slug: string; name: string; projectId?: string };
  })[];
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
  importAccessScopeByFolderId?: Map<string, { environment: string; secretPath: string }>;
  userId?: string;
  personalOverridesBehavior?: PersonalOverridesBehavior;
  projectId?: string;
  projectFolderGrantDAL?: Pick<TProjectFolderGrantDALFactory, "find">;
  kmsDataKeyService: TKmsDataKeyService;
  actorOrgId: string;
  abortSignal?: AbortSignal;
}) => {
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
    parentImportedSecrets: (TSecretsV2 & {
      secretValueHidden: boolean;
      secretTags: {
        slug: string;
        name: string;
        id: string;
        color?: string | null;
      }[];
    })[];
    inheritedSecretPath?: string;
    ancestorSet: Set<string>;
  }[] = [{ secretImports: rootSecretImports, depth: 0, parentImportedSecrets: [], ancestorSet: new Set() }];

  const processedImports: TSecretImportSecretsV2[] = [];

  // `find` returns `projectId` and `findByFolderIds` does not. Imports never read it, so a common
  // base type without it lets either result be assigned without unsafe casts.
  type TImportedSecret = Omit<Awaited<ReturnType<typeof secretDAL.find>>[number], "projectId">;

  while (stack.length) {
    throwIfClientDisconnected(abortSignal);
    const { secretImports, depth, parentImportedSecrets, inheritedSecretPath, ancestorSet } = stack.pop()!;

    if (depth > LEVEL_BREAK) continue;
    const sanitizedImports = secretImports.filter(
      ({ importPath, importEnv }) => !ancestorSet.has(getImportSourceKey(importEnv.id, normalizeSecretPath(importPath)))
    );

    if (!sanitizedImports.length) continue;

    // Deduplicate identical imports for the same destination folder within this batch
    const seenInBatch = new Set<string>();
    const uniqueImports = sanitizedImports.filter(({ folderId, importPath, importEnv }) => {
      const key = `${folderId}=${getImportSourceKey(importEnv.id, normalizeSecretPath(importPath))}`;
      if (seenInBatch.has(key)) return false;
      seenInBatch.add(key);
      return true;
    });

    const uniqueSourcePaths = unique(
      uniqueImports.map(({ importEnv, importPath }) => ({
        envId: importEnv.id,
        secretPath: normalizeSecretPath(importPath)
      })),
      (item) => `${item.envId}-${item.secretPath}`
    );

    const rawImportedFolders = await folderDAL.findByManySecretPath(uniqueSourcePaths);
    const importedFolders = rawImportedFolders.filter((folder): folder is NonNullable<typeof folder> =>
      Boolean(folder)
    );
    if (!importedFolders.length) continue;

    const importedFolderIds = importedFolders.map((el) => el.id);

    if (!importedFolderIds.length) continue;

    const importedFolderGroupBySourceImport = groupBy(
      importedFolders,
      (i) => `${i.envId}-${normalizeSecretPath(i.path)}`
    );

    // Map each unique import's source folder BEFORE processReservedImports rewrites importPath/importEnv
    const sourceFolderByImportId = new Map<string, (typeof importedFolders)[number]>();
    uniqueImports.forEach((imp) => {
      const folder =
        importedFolderGroupBySourceImport[`${imp.importEnv.id}-${normalizeSecretPath(imp.importPath)}`]?.[0];
      if (folder) {
        sourceFolderByImportId.set(imp.id, folder);
      }
    });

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

    const importedSecretsGroupByFolderId = groupBy(importedSecrets, (i) => i.folderId);

    const processedBatchImports = await processReservedImports(uniqueImports, secretImportDAL);

    const nextAncestorSet = new Set(ancestorSet);
    processedBatchImports.forEach(({ importPath, importEnv }) => {
      nextAncestorSet.add(getImportSourceKey(importEnv.id, normalizeSecretPath(importPath)));
    });

    // Batch-check ProjectFolderGrants for cross-project imports in this batch.
    // Reserved (replication) imports are excluded: their secrets are already
    // stored locally and encrypted with the target project's key.
    const grantedFolderIds = new Set<string>();
    const org = await orgDAL.findOrgById(actorOrgId);
    const crossProjectAllowed = org?.allowCrossProjectSecretSharing ?? false;
    if (projectId && projectFolderGrantDAL && crossProjectAllowed) {
      const crossProjectItems: {
        sourceFolderId: string;
        sourceProjectId: string;
      }[] = [];
      for (const { importPath, importEnv, isReserved, id } of processedBatchImports) {
        if (!isReserved && importEnv.projectId && importEnv.projectId !== projectId) {
          const sourceFolder =
            sourceFolderByImportId.get(id) ||
            importedFolderGroupBySourceImport[`${importEnv.id}-${normalizeSecretPath(importPath)}`]?.[0];
          if (sourceFolder?.id) {
            crossProjectItems.push({
              sourceFolderId: sourceFolder.id,
              sourceProjectId: importEnv.projectId
            });
          }
        }
      }

      if (crossProjectItems.length > 0) {
        const grants = await projectFolderGrantDAL.find({
          $in: {
            sourceFolderId: crossProjectItems.map((c) => c.sourceFolderId)
          },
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

    const isFirstIteration = !processedImports.length;
    processedBatchImports.forEach(({ importPath, importEnv, id, folderId, isReserved, replicationImportId }) => {
      const sourceImportFolder =
        sourceFolderByImportId.get(id) ||
        importedFolderGroupBySourceImport[`${importEnv.id}-${normalizeSecretPath(importPath)}`]?.[0];

      const isCrossProject =
        !isReserved && Boolean(projectId && importEnv.projectId && importEnv.projectId !== projectId);
      const accessScope =
        isCrossProject && importAccessScopeByFolderId?.get(folderId)
          ? importAccessScopeByFolderId.get(folderId)!
          : { environment: importEnv.slug, secretPath: normalizeSecretPath(importPath) };

      // Skip cross-project imports that have no corresponding ProjectFolderGrant
      if (isCrossProject && !grantedFolderIds.has(sourceImportFolder?.id || "")) {
        return;
      }

      // For cross-project imports, use the source project's decryptor when available
      const activeDecryptor =
        isCrossProject && importEnv.projectId && projectDecryptors.has(importEnv.projectId)
          ? projectDecryptors.get(importEnv.projectId)!
          : decryptor;

      const secretsWithDuplicate = (importedSecretsGroupByFolderId?.[sourceImportFolder?.id as string] || [])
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
          secretKey: item.key,
          secretMetadata: item.secretMetadata.map((metadata) => ({
            key: metadata.key,
            value: metadata.encryptedValue ? activeDecryptor(metadata.encryptedValue) : metadata.value || "",
            isEncrypted: Boolean(metadata.encryptedValue)
          })),
          secretValue: viewSecretValue ? activeDecryptor(item.encryptedValue) : INFISICAL_SECRET_VALUE_HIDDEN_MASK,
          secretValueHidden: !viewSecretValue,
          secretTags: item.tags,
          secretComment: activeDecryptor(item.encryptedComment),
          environment: importEnv.slug,
          secretPath: importAccessScopeByFolderId?.get(folderId)?.secretPath ?? inheritedSecretPath ?? "",
          workspace: "", // This field should not be used, it's only here to keep the older Python SDK versions backwards compatible with the new Postgres backend.
          _id: item.id // The old Python SDK depends on the _id field being returned. We return this to keep the older Python SDK versions backwards compatible with the new Postgres backend.
        }));

      if (!isCrossProject && deeperImportsGroupByFolderId?.[sourceImportFolder?.id || ""]) {
        const deeperImportsForFolder = deeperImportsGroupByFolderId[sourceImportFolder?.id || ""];

        if (deeperImportsForFolder.length > 0) {
          const resolvedSecretPath = importAccessScopeByFolderId?.get(folderId)?.secretPath ?? inheritedSecretPath;
          stack.push({
            secretImports: deeperImportsForFolder,
            depth: depth + 1,
            parentImportedSecrets: secretsWithDuplicate,
            inheritedSecretPath: resolvedSecretPath,
            ancestorSet: nextAncestorSet
          });
        }
      }

      if (isFirstIteration) {
        processedImports.push({
          secretPath: importPath,
          environment: importEnv.slug,
          accessScope,
          environmentInfo: importEnv,
          folderId: sourceImportFolder?.id,
          id,
          // The import the user sees: a replication import's values come through its reserved row, which reports
          // the same source environment and path as a regular import of that source.
          importId: replicationImportId ?? id,
          importFolderId: folderId,
          secrets: secretsWithDuplicate,
          crossProjectImport: isCrossProject
        });
      } else {
        parentImportedSecrets.push(...secretsWithDuplicate);
      }
    });
  }
  /* eslint-enable */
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
