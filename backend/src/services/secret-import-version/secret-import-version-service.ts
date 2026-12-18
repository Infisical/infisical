import { Knex } from "knex";

import { EventModificationType } from "@app/domains/platform/events/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { SecretReadAccess, TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { ProjectEvents } from "@app/ee/services/project-events/project-events-types";
import { shouldApplyPolicy } from "@app/ee/services/secret-change-policy/secret-change-policy-fns";
import { TSecretChangePolicyServiceFactory } from "@app/ee/services/secret-change-policy/secret-change-policy-service";
import { TSecretChangeRequestServiceFactory } from "@app/ee/services/secret-change-request/secret-change-request-service";
import { ImportPinChangeRequestOutcome } from "@app/ee/services/secret-change-request/secret-change-request-types";
import { MAX_REPLICATION_DEPTH } from "@app/ee/services/secret-replication/secret-replication-constants";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ConflictError, NotFoundError, throwIfClientDisconnected } from "@app/lib/errors";
import { groupBy, unique } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";

import { TProjectEnvDALFactory } from "../project-env/project-env-dal";
import { TProjectDALFactory } from "../project/project-dal";
import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretImportDALFactory } from "../secret-import/secret-import-dal";
import { assertSourceNotImported } from "../secret-import/secret-import-fns";
import { TSecretV2BridgeDALFactory } from "../secret-v2-bridge/secret-v2-bridge-dal";
import { TSecretVersionV2DALFactory } from "../secret-v2-bridge/secret-version-dal";
import { TSecretQueueFactory } from "../secret/secret-queue";
import { TSecretImportVersionDALFactory } from "./secret-import-version-dal";
import {
  assertPinnedImportNotCyclic,
  computeImportPinDiff,
  emitPinnedImportModified,
  findPinnedImportOrThrow,
  pinSourceVersions,
  reconcileImportPins,
  resolvePinnedKeyWinners,
  toPinnedImportedSecret
} from "./secret-import-version-fns";
import {
  TCreatePinnedSecretImportDTO,
  TDeletePinnedSecretImportDTO,
  TGetSecretsFromPinnedImportsDTO,
  THoldImportPinsForApprovalDTO,
  TMovePinsOfUpdatedSecretsDTO,
  TPinCreatedSecretsDTO,
  TPinnedImportSecrets,
  TPinPolicyScope,
  TPinWriteActor,
  TReconcilePinsOfSourcePathsDTO,
  TRemovePinsOfDeletedSecretsDTO,
  TSyncPinnedImportDestinationsDTO,
  TUnpinnedImport,
  TUpdatePinnedSecretImportDTO
} from "./secret-import-version-types";

type TSecretImportVersionServiceFactoryDep = {
  secretImportDAL: Pick<
    TSecretImportDALFactory,
    | "transaction"
    | "find"
    | "findByIds"
    | "findOne"
    | "findIncludingExpired"
    | "countByFolderId"
    | "findLastImportPosition"
    | "create"
    | "update"
    | "delete"
    | "updateAllPosition"
    | "findByFolderIds"
    | "findPinnedByFolderIds"
    | "findPinnedReadingPaths"
    | "updateById"
  >;
  secretImportVersionDAL: Pick<
    TSecretImportVersionDALFactory,
    | "batchInsert"
    | "delete"
    | "find"
    | "findPinsByImportFolderId"
    | "findPinsByImportId"
    | "findImportsPinningSecretIds"
    | "findPinnedVersionsByImportIds"
    | "pinLatestVersionsToDirectImports"
    | "moveNewerPinsBySecretIds"
    | "deletePinsBySecretIds"
    | "upsertNewerPins"
  >;
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "findLatestSharedVersionsByFolderId">;
  folderDAL: Pick<
    TSecretFolderDALFactory,
    | "findBySecretPath"
    | "findByManySecretPath"
    | "findSecretPathByFolderIds"
    | "lockFoldersForUpdate"
    | "lockFoldersForNoKeyUpdate"
    | "tryLockFoldersForNoKeyUpdate"
    | "tryLockFoldersForShare"
  >;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "findBySlugs" | "findById">;
  projectDAL: Pick<TProjectDALFactory, "checkProjectUpgradeStatus">;
  secretsPermissionService: Pick<TSecretsPermissionService, "getSecretsPermission">;
  licenseService: Pick<TLicenseService, "getPlan">;
  eventEmitter: TEventEmitter;
  secretQueueService: Pick<TSecretQueueFactory, "syncSecrets" | "reconcileSecretImportPins">;
  secretV2BridgeDAL: Pick<TSecretV2BridgeDALFactory, "invalidateSecretCacheByProjectId">;
  secretChangePolicyService: Pick<TSecretChangePolicyServiceFactory, "getSecretApprovalPolicyByPaths">;
  secretChangeRequestService: Pick<
    TSecretChangeRequestServiceFactory,
    "syncImportPinChangeRequest" | "closeImportPinChangeRequests"
  >;
};

export const PINS_AWAITING_APPROVAL_STATUS =
  "The source has newer secret versions waiting for approval in a secret change request. The import keeps serving its current versions until the request is merged.";

type TPolicyCheckedImport = { id: string; folderId: string; ignoreChangePolicy: boolean };

export type TSecretImportVersionServiceFactory = ReturnType<typeof secretImportVersionServiceFactory>;

export const secretImportVersionServiceFactory = ({
  secretImportDAL,
  secretImportVersionDAL,
  secretVersionV2BridgeDAL,
  folderDAL,
  projectEnvDAL,
  projectDAL,
  secretsPermissionService,
  licenseService,
  eventEmitter,
  secretQueueService,
  secretV2BridgeDAL,
  secretChangePolicyService,
  secretChangeRequestService
}: TSecretImportVersionServiceFactoryDep) => {
  const $queueReconcileOfSource = async ({
    actor,
    projectId,
    sourceEnv,
    sourcePath
  }: Pick<TCreatePinnedSecretImportDTO, "actor" | "projectId"> & {
    sourceEnv: { slug: string; name: string };
    sourcePath: string;
  }) =>
    secretQueueService.reconcileSecretImportPins({
      secretPath: sourcePath,
      orgId: actor.org.id,
      projectId,
      environmentSlug: sourceEnv.slug,
      environmentName: sourceEnv.name,
      actorId: actor.principal.id,
      actor: actor.principal.type
    });

  const $resolveHeldImports = async <T extends TPolicyCheckedImport>(
    secretImports: T[],
    { projectId, actor }: Pick<TPinWriteActor, "projectId" | "actor">,
    tx?: Knex
  ) => {
    const heldImports = new Map<
      string,
      { secretImport: T; holdDto: Omit<THoldImportPinsForApprovalDTO, keyof TPinWriteActor> }
    >();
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
          secretImport,
          holdDto: {
            secretImportId: secretImport.id,
            policyId: policy.id,
            destinationFolder: {
              id: destinationFolder.id,
              path: destinationFolder.path,
              environmentSlug: destinationFolder.environmentSlug
            }
          }
        });
      });
    }
    return heldImports;
  };

  const createImport = async ({
    environment,
    data,
    actor,
    projectId,
    path: secretPath
  }: TCreatePinnedSecretImportDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionActions.Create,
      subject: ProjectPermissionSub.SecretImports,
      fields: { environment, secretPath }
    });

    if (data.sourceProjectId && data.sourceProjectId !== projectId) {
      throw new BadRequestError({ message: "Replication is not supported for cross-project imports" });
    }

    SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
      environment: data.environment,
      secretPath: data.path
    });

    await projectDAL.checkProjectUpgradeStatus(projectId);

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder) {
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`
      });
    }

    const [importEnv] = await projectEnvDAL.findBySlugs(projectId, [data.environment]);
    if (!importEnv) {
      throw new NotFoundError({
        message: `Environment with slug '${data.environment}' in project with ID '${projectId}' not found`
      });
    }

    const source = { environment: data.environment, secretPath: data.path };
    await assertPinnedImportNotCyclic({
      folderDAL,
      secretImportDAL,
      projectId,
      destination: { environment, environmentId: folder.environment.id, secretPath },
      source
    });

    const resourceLimits = await getResourceLimits(licenseService, actor.org.id);
    const { doc: secImport, isHeld: isCreateHeld } = await secretImportDAL.transaction(async (tx) => {
      await assertSourceNotImported(
        { folderDAL, secretImportDAL },
        {
          folderId: folder.id,
          folderPath: secretPath,
          sourceEnv: importEnv,
          sourcePath: data.path,
          isReplication: true
        },
        tx
      );
      if (resourceLimits.max(ResourceLimit.ImportsPerFolder) !== null) {
        resourceLimits.assertWithin({
          limit: ResourceLimit.ImportsPerFolder,
          used: await secretImportDAL.countByFolderId(folder.id, tx),
          describe: (max) =>
            `Folder '${secretPath}' already has the maximum of ${max} secret imports. Remove imports you no longer use before adding another.`
        });
      }
      const lastPos = await secretImportDAL.findLastImportPosition(folder.id, tx);
      const doc = await secretImportDAL.create(
        {
          folderId: folder.id,
          position: lastPos + 1,
          importEnv: importEnv.id,
          importPath: data.path,
          isReplication: true,
          isPinned: true,
          ignoreChangePolicy: false
        },
        tx
      );
      const heldImports = await $resolveHeldImports([doc], { projectId, actor: actor.principal.type }, tx);
      const isHeld = heldImports.has(doc.id);
      let createdImport = doc;
      if (isHeld) {
        [createdImport] = await secretImportDAL.update(
          { id: doc.id, folderId: folder.id },
          { replicationStatus: PINS_AWAITING_APPROVAL_STATUS, isReplicationSuccess: false },
          tx
        );
      } else {
        await pinSourceVersions(
          { folderDAL, secretVersionV2BridgeDAL, secretImportVersionDAL, projectId, secretImportId: doc.id, source },
          tx
        );
      }
      await emitPinnedImportModified(
        {
          eventEmitter,
          secretImportId: doc.id,
          projectId,
          environment,
          secretPath: folder.path,
          modificationType: EventModificationType.Created
        },
        tx
      );
      return { doc: createdImport, isHeld };
    });

    if (isCreateHeld) {
      await $queueReconcileOfSource({ actor, projectId, sourceEnv: importEnv, sourcePath: data.path });
    }
    await secretQueueService.syncSecrets({
      secretPath,
      orgId: actor.org.id,
      projectId,
      environmentSlug: environment,
      environmentName: folder.environment.name,
      actorId: actor.principal.id,
      actor: actor.principal.type,
      events: [{ type: ProjectEvents.SecretImportMutation, projectId, secretPath, environment }]
    });
    await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId);
    return { ...secImport, importEnv };
  };

  const updateImport = async ({
    path: secretPath,
    environment,
    projectId,
    actor,
    data,
    id
  }: TUpdatePinnedSecretImportDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionActions.Edit,
      subject: ProjectPermissionSub.SecretImports,
      fields: { environment, secretPath }
    });

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder) {
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`
      });
    }

    const existing = await secretImportDAL.findOne({ folderId: folder.id, id });
    if (!existing) throw new NotFoundError({ message: `Secret import with ID '${id}' not found` });

    const sourceEnv = data.environment
      ? (await projectEnvDAL.findBySlugs(projectId, [data.environment]))?.[0]
      : await projectEnvDAL.findById(existing.importEnv);
    if (!sourceEnv) {
      throw new NotFoundError({
        message: data.environment
          ? `Environment with slug '${data.environment}' in project with ID '${projectId}' not found`
          : `The environment that secret import with ID '${id}' reads from was not found`
      });
    }
    const sourcePath = data.path || existing.importPath;
    const source = { environment: sourceEnv.slug, secretPath: sourcePath };
    const isSourceChanging = sourceEnv.id !== existing.importEnv || sourcePath !== existing.importPath;

    if (data.environment || data.path) {
      SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, source);
    }
    if (isSourceChanging) {
      await assertPinnedImportNotCyclic({
        folderDAL,
        secretImportDAL,
        projectId,
        destination: { environment, environmentId: folder.environment.id, secretPath },
        source
      });
    }

    let isRepointHeld = false;
    const updatedSecImport = await secretImportDAL.transaction(async (tx) => {
      await folderDAL.lockFoldersForUpdate([folder.id], tx);
      const current = await findPinnedImportOrThrow({ secretImportDAL, folderId: folder.id, id }, tx);
      if (current.importEnv !== existing.importEnv || current.importPath !== existing.importPath) {
        throw new ConflictError({
          message: `Secret import with ID '${id}' changed while it was being updated. Reload it and try again.`
        });
      }

      if (isSourceChanging) {
        await assertSourceNotImported(
          { folderDAL, secretImportDAL },
          {
            folderId: folder.id,
            folderPath: secretPath,
            sourceEnv,
            sourcePath,
            isReplication: true,
            excludeImportId: id
          },
          tx
        );
        await secretChangeRequestService.closeImportPinChangeRequests(
          { secretImportId: id, closedByUserId: actor.principal.type === ActorType.USER ? actor.principal.id : null },
          tx
        );
        await secretImportVersionDAL.delete({ secretImportId: id }, tx);
        const heldImports = await $resolveHeldImports([current], { projectId, actor: actor.principal.type }, tx);
        isRepointHeld = heldImports.has(id);
        if (!isRepointHeld) {
          await pinSourceVersions(
            { folderDAL, secretVersionV2BridgeDAL, secretImportVersionDAL, projectId, secretImportId: id, source },
            tx
          );
        }
      }

      const nextPosition =
        data.position !== undefined && data.position !== current.position ? data.position : undefined;
      if (nextPosition !== undefined) {
        const lastPos = await secretImportDAL.findLastImportPosition(folder.id, tx);
        if (!Number.isInteger(nextPosition) || nextPosition < 1 || nextPosition > lastPos) {
          throw new BadRequestError({
            message: `Position '${nextPosition}' is not valid. Use a whole number between 1 and ${lastPos}.`
          });
        }
        await secretImportDAL.updateAllPosition(folder.id, current.position, nextPosition, 1, tx);
      }

      if (!isSourceChanging && nextPosition === undefined) return current;

      const [doc] = await secretImportDAL.update(
        { id, folderId: folder.id },
        {
          position: nextPosition,
          importEnv: isSourceChanging ? sourceEnv.id : undefined,
          importPath: isSourceChanging ? sourcePath : undefined,
          ...(isSourceChanging && {
            replicationStatus: isRepointHeld ? PINS_AWAITING_APPROVAL_STATUS : null,
            isReplicationSuccess: !isRepointHeld
          })
        },
        tx
      );
      await emitPinnedImportModified(
        {
          eventEmitter,
          secretImportId: doc.id,
          projectId,
          environment,
          secretPath: folder.path,
          modificationType: EventModificationType.Updated
        },
        tx
      );
      return doc;
    });

    if (isRepointHeld) {
      await $queueReconcileOfSource({ actor, projectId, sourceEnv, sourcePath });
    }
    if (isSourceChanging) {
      await secretQueueService.syncSecrets({
        secretPath,
        orgId: actor.org.id,
        projectId,
        environmentSlug: environment,
        environmentName: folder.environment.name,
        actorId: actor.principal.id,
        actor: actor.principal.type,
        events: [{ type: ProjectEvents.SecretImportMutation, projectId, secretPath, environment }]
      });
    }
    await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId);
    return { ...updatedSecImport, importEnv: sourceEnv };
  };

  const deleteImport = async ({
    path: secretPath,
    environment,
    projectId,
    actor,
    id
  }: TDeletePinnedSecretImportDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionActions.Delete,
      subject: ProjectPermissionSub.SecretImports,
      fields: { environment, secretPath }
    });

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder) {
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`
      });
    }

    const secImport = await secretImportDAL.transaction(async (tx) => {
      await folderDAL.lockFoldersForUpdate([folder.id], tx);
      const current = await findPinnedImportOrThrow({ secretImportDAL, folderId: folder.id, id }, tx);
      await secretChangeRequestService.closeImportPinChangeRequests(
        { secretImportId: id, closedByUserId: actor.principal.type === ActorType.USER ? actor.principal.id : null },
        tx
      );
      await secretImportDAL.delete({ folderId: folder.id, id }, tx);
      await secretImportDAL.updateAllPosition(folder.id, current.position, -1, 1, tx);
      await emitPinnedImportModified(
        {
          eventEmitter,
          secretImportId: current.id,
          projectId,
          environment,
          secretPath: folder.path,
          modificationType: EventModificationType.Deleted
        },
        tx
      );

      const importEnv = await projectEnvDAL.findById(current.importEnv, tx);
      if (!importEnv) {
        throw new NotFoundError({
          message: `The environment that secret import with ID '${id}' reads from was not found`
        });
      }
      return { ...current, importEnv };
    });

    await secretQueueService.syncSecrets({
      secretPath,
      orgId: actor.org.id,
      projectId,
      environmentSlug: environment,
      environmentName: folder.environment.name,
      actorId: actor.principal.id,
      actor: actor.principal.type,
      events: [{ type: ProjectEvents.SecretImportMutation, projectId, secretPath, environment }]
    });
    await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId);
    return secImport;
  };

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

  const holdImportPinsForApproval = async (
    {
      secretImportId,
      policyId,
      destinationFolder,
      projectId,
      actor,
      actorId,
      actorOrgId
    }: THoldImportPinsForApprovalDTO,
    tx: Knex
  ) => {
    await folderDAL.lockFoldersForNoKeyUpdate([destinationFolder.id], tx);
    const secretImport = await secretImportDAL.findOne({ id: secretImportId, folderId: destinationFolder.id }, tx);
    if (!secretImport?.isPinned) return null;

    const [sourceFolder] = await folderDAL.findByManySecretPath(
      [{ envId: secretImport.importEnv, secretPath: secretImport.importPath }],
      tx
    );
    const lines = await computeImportPinDiff(
      { secretVersionV2BridgeDAL, secretImportVersionDAL, secretImportId, sourceFolderId: sourceFolder?.id },
      tx
    );
    const result = await secretChangeRequestService.syncImportPinChangeRequest(
      {
        policyId,
        projectId,
        folderId: destinationFolder.id,
        environment: destinationFolder.environmentSlug,
        secretPath: destinationFolder.path,
        secretImportId,
        actor,
        actorId,
        actorOrgId,
        lines: lines.map(({ op, fromSecretVersionId, toSecretVersionId }) => ({
          op,
          fromSecretVersionId,
          toSecretVersionId
        }))
      },
      tx
    );

    let replicationStatus: string | null = null;
    if (result.outcome === ImportPinChangeRequestOutcome.Refused) replicationStatus = result.reason;
    else if (lines.length) replicationStatus = PINS_AWAITING_APPROVAL_STATUS;
    if ((secretImport.replicationStatus ?? null) !== replicationStatus) {
      await secretImportDAL.updateById(
        secretImportId,
        { lastReplicated: new Date(), replicationStatus, isReplicationSuccess: replicationStatus === null },
        tx
      );
    }
    return result;
  };

  const $tryLockImportsForSecretWrite = async <T extends { folderId: string }>(secretImports: T[], tx: Knex) => {
    const lockedFolders = await folderDAL.tryLockFoldersForShare(
      unique(secretImports.map(({ folderId }) => folderId)),
      tx
    );
    const lockedFolderIds = new Set(lockedFolders.map(({ id }) => id));
    return secretImports.filter(({ folderId }) => lockedFolderIds.has(folderId));
  };

  const pinCreatedSecrets = async ({ sourceFolder, secretIds, ...policyScope }: TPinCreatedSecretsDTO, tx: Knex) => {
    if (!secretIds.length) return [];
    const directImports = await secretImportDAL.find(
      { importEnv: sourceFolder.envId, importPath: sourceFolder.path, isPinned: true },
      tx
    );
    if (!directImports.length) return [];

    const heldImports = await $resolveHeldImports(directImports, policyScope, tx);
    const freeImports = directImports.filter(({ id }) => !heldImports.has(id));
    if (!freeImports.length) return [];

    const lockedImports = await $tryLockImportsForSecretWrite(freeImports, tx);
    if (!lockedImports.length) return [];
    return secretImportVersionDAL.pinLatestVersionsToDirectImports(
      {
        sourceFolderId: sourceFolder.id,
        importEnv: sourceFolder.envId,
        importPath: sourceFolder.path,
        secretImportIds: lockedImports.map(({ id }) => id),
        secretIds
      },
      tx
    );
  };

  const $findWritableImportIdsPinningSecrets = async (secretIds: string[], policyScope: TPinPolicyScope, tx: Knex) => {
    const pinningImports = await secretImportVersionDAL.findImportsPinningSecretIds(secretIds, tx);
    if (!pinningImports.length) return [];
    const heldImports = await $resolveHeldImports(pinningImports, policyScope, tx);

    const blockedImportIds = new Set(heldImports.keys());
    const unblockedImports = pinningImports.filter(({ id }) => !blockedImportIds.has(id));
    if (heldImports.size && unblockedImports.length) {
      const sourceFolders = await folderDAL.findByManySecretPath(
        unblockedImports.map(({ importEnv, importPath }) => ({ envId: importEnv, secretPath: importPath })),
        tx
      );
      const sourceFolderIdByImportId = new Map(
        unblockedImports.map(({ id }, index) => [id, sourceFolders[index]?.id] as const)
      );
      const blockedSourceFolderIds = new Set(
        Array.from(heldImports.values(), ({ holdDto }) => holdDto.destinationFolder.id)
      );
      for (let depth = 0; depth <= MAX_REPLICATION_DEPTH; depth += 1) {
        const newlyBlocked = unblockedImports.filter(({ id }) => {
          const sourceFolderId = sourceFolderIdByImportId.get(id);
          return !blockedImportIds.has(id) && sourceFolderId && blockedSourceFolderIds.has(sourceFolderId);
        });
        if (!newlyBlocked.length) break;
        newlyBlocked.forEach(({ id, folderId }) => {
          blockedImportIds.add(id);
          blockedSourceFolderIds.add(folderId);
        });
      }
    }
    const lockedImports = await $tryLockImportsForSecretWrite(
      pinningImports.filter(({ id }) => !blockedImportIds.has(id)),
      tx
    );
    return lockedImports.map(({ id }) => id);
  };

  const movePinsOfUpdatedSecrets = async (
    { sourceFolderId, secretIds, ...policyScope }: TMovePinsOfUpdatedSecretsDTO,
    tx: Knex
  ) => {
    if (!secretIds.length) return [];
    const secretImportIds = await $findWritableImportIdsPinningSecrets(secretIds, policyScope, tx);
    if (!secretImportIds.length) return [];
    return secretImportVersionDAL.moveNewerPinsBySecretIds({ sourceFolderId, secretIds, secretImportIds }, tx);
  };

  const removePinsOfDeletedSecrets = async (
    { secretIds, ...policyScope }: TRemovePinsOfDeletedSecretsDTO,
    tx: Knex
  ) => {
    if (!secretIds.length) return [];
    const secretImportIds = await $findWritableImportIdsPinningSecrets(secretIds, policyScope, tx);
    if (!secretImportIds.length) return [];
    return secretImportVersionDAL.deletePinsBySecretIds({ secretIds, secretImportIds }, tx);
  };

  const $queueReconcileOfImportsLeftToWorker = async (
    secretImports: { importEnv: string; importPath: string }[],
    { projectId, actor, actorId, actorOrgId }: TPinWriteActor
  ) => {
    try {
      const sourcePaths = unique(secretImports, ({ importEnv, importPath }) => `${importEnv}:${importPath}`);
      for (const { importEnv, importPath } of sourcePaths) {
        // eslint-disable-next-line no-await-in-loop
        const sourceEnv = await projectEnvDAL.findById(importEnv);
        if (sourceEnv) {
          // eslint-disable-next-line no-await-in-loop
          await secretQueueService.reconcileSecretImportPins({
            projectId,
            orgId: actorOrgId,
            secretPath: importPath,
            environmentSlug: sourceEnv.slug,
            environmentName: sourceEnv.name,
            actor,
            actorId
          });
        }
      }
    } catch (error) {
      logger.error(
        error,
        `Failed to queue the pin reconcile of imports a folder change left to the worker [projectId=${projectId}]`
      );
    }
  };

  const reconcilePinsOfSourcePaths = async (
    { sourcePaths, ...pinWriteActor }: TReconcilePinsOfSourcePathsDTO,
    tx: Knex
  ) => {
    const pinnedImports = await secretImportDAL.findPinnedReadingPaths(sourcePaths, tx);
    if (!pinnedImports.length) return [];

    const lockedFolders = await folderDAL.tryLockFoldersForNoKeyUpdate(
      unique(pinnedImports.map(({ folderId }) => folderId)),
      tx
    );
    const lockedFolderIds = new Set(lockedFolders.map(({ id }) => id));
    const currentImports = await secretImportDAL.findPinnedReadingPaths(sourcePaths, tx);
    const lockedImports = currentImports.filter(({ folderId }) => lockedFolderIds.has(folderId));
    const busyImports = currentImports.filter(({ folderId }) => !lockedFolderIds.has(folderId));

    const heldImports = await $resolveHeldImports(lockedImports, pinWriteActor, tx);
    const importsLeftToWorker = [
      ...busyImports,
      ...Array.from(heldImports.values(), ({ secretImport }) => secretImport)
    ];
    if (importsLeftToWorker.length) {
      const queueReconcile = () => $queueReconcileOfImportsLeftToWorker(importsLeftToWorker, pinWriteActor);
      const commit = (tx as unknown as Partial<Knex.Transaction>).executionPromise;
      if (commit) {
        void commit.then(queueReconcile, () => undefined);
      } else {
        await queueReconcile();
      }
    }

    const freeImports = lockedImports.filter(({ id }) => !heldImports.has(id));
    const sourceFolders = await folderDAL.findByManySecretPath(
      freeImports.map(({ importEnv, importPath }) => ({ envId: importEnv, secretPath: importPath })),
      tx
    );
    const changedImportIds: string[] = [];
    /* eslint-disable no-await-in-loop */
    for (const [index, freeImport] of freeImports.entries()) {
      const sourceFolderId = sourceFolders[index]?.id;
      if (sourceFolderId) {
        const { upsertedCount, deletedCount } = await reconcileImportPins(
          { secretVersionV2BridgeDAL, secretImportVersionDAL, secretImportId: freeImport.id, sourceFolderId },
          tx
        );
        if (upsertedCount + deletedCount > 0) changedImportIds.push(freeImport.id);
      } else {
        const removedPins = await secretImportVersionDAL.delete({ secretImportId: freeImport.id }, tx);
        if (removedPins.length) changedImportIds.push(freeImport.id);
      }
    }
    /* eslint-enable no-await-in-loop */
    return changedImportIds;
  };

  const syncPinnedImportDestinations = async ({
    projectId,
    orgId,
    actor,
    actorId,
    secretImportIds
  }: TSyncPinnedImportDestinationsDTO) => {
    const importIds = unique(secretImportIds);
    if (!importIds.length) return;
    try {
      const secretImports = await secretImportDAL.findByIds(importIds);
      const destinationFolders = await folderDAL.findSecretPathByFolderIds(
        projectId,
        unique(secretImports.map(({ folderId }) => folderId))
      );
      const results = await Promise.allSettled(
        destinationFolders.flatMap((destinationFolder) =>
          destinationFolder
            ? [
                secretQueueService.syncSecrets({
                  projectId,
                  orgId,
                  secretPath: destinationFolder.path,
                  environmentSlug: destinationFolder.environmentSlug,
                  environmentName: destinationFolder.environmentName,
                  actorId,
                  actor,
                  _depth: 1,
                  events: [
                    {
                      type: ProjectEvents.SecretImportMutation,
                      projectId,
                      secretPath: destinationFolder.path,
                      environment: destinationFolder.environmentSlug
                    }
                  ]
                })
              ]
            : []
        )
      );
      results.forEach((result) => {
        if (result.status === "rejected") {
          logger.error(
            result.reason,
            `Failed to sync a pinned import destination after its pins changed [projectId=${projectId}]`
          );
        }
      });
    } catch (error) {
      logger.error(
        error,
        `Failed to sync pinned import destinations after their pins changed [projectId=${projectId}]`
      );
    }
  };

  return {
    createImport,
    updateImport,
    deleteImport,
    getSecretsFromPinnedImports,
    findUnpinnedImportsInPinnedChains,
    holdImportPinsForApproval,
    findImportsHeldByChangePolicy: $resolveHeldImports,
    pinCreatedSecrets,
    movePinsOfUpdatedSecrets,
    removePinsOfDeletedSecrets,
    reconcilePinsOfSourcePaths,
    syncPinnedImportDestinations
  };
};
