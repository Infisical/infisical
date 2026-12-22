import { Knex } from "knex";

import { TSecretImports } from "@app/db/schemas";
import { EventModificationType } from "@app/domains/platform/events/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { SecretReadAccess, TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { TSecretChangePolicyServiceFactory } from "@app/ee/services/secret-change-policy/secret-change-policy-service";
import { TSecretChangeRequestServiceFactory } from "@app/ee/services/secret-change-request/secret-change-request-service";
import { ImportPinChangeRequestOutcome } from "@app/ee/services/secret-change-request/secret-change-request-types";
import { SECRET_IMPORT_REPLICATION_QUEUED } from "@app/ee/services/secret-replication/secret-replication-constants";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ConflictError, NotFoundError } from "@app/lib/errors";
import { unique } from "@app/lib/fn";
import { runAfterCommit } from "@app/lib/knex";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { getResourceLimits } from "@app/lib/resource-limits";

import { TProjectEnvDALFactory } from "../project-env/project-env-dal";
import { TProjectDALFactory } from "../project/project-dal";
import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretImportDALFactory } from "../secret-import/secret-import-dal";
import {
  assertImportsPerFolderWithinLimit,
  assertSourceNotImported,
  emitSecretImportModified
} from "../secret-import/secret-import-fns";
import { TDeleteSecretImportDTO, TUpdateSecretImportDTO } from "../secret-import/secret-import-types";
import { TSecretV2BridgeDALFactory } from "../secret-v2-bridge/secret-v2-bridge-dal";
import { TSecretVersionV2DALFactory } from "../secret-v2-bridge/secret-version-dal";
import { TSecretQueueFactory } from "../secret/secret-queue";
import { TSecretImportVersionDALFactory } from "./secret-import-version-dal";
import {
  assertPinnedImportNotCyclic,
  computeImportPinDiff,
  findPinnedImportOrThrow,
  pinnedImportReaderFactory,
  pinSourceVersions,
  reconcileImportPins,
  resolveSourcePins,
  toImportDestinationSync,
  toPinStatus
} from "./secret-import-version-fns";
import {
  PIN_DESTINATION_SYNC_FAILED_STATUS,
  PINS_AWAITING_APPROVAL_STATUS,
  TCreatePinnedSecretImportDTO,
  TDeleteTwinOfReplicatedImportDTO,
  THoldImportPinsForApprovalDTO,
  TMovePinsOfUpdatedSecretsDTO,
  TPinCreatedSecretsDTO,
  TPinPolicyScope,
  TPinWriteActor,
  TReconcilePinsOfSourcePathsDTO,
  TReleasePinsOfDeletedEnvironmentDTO,
  TRemovePinsOfDeletedSecretsDTO,
  TRepointTwinOfReplicatedImportDTO,
  TResyncPinnedSecretImportDTO,
  TRestorePinsOfEnvironmentDTO,
  TSoftDeletePinsOfEnvironmentDTO,
  TSourcePin,
  TSyncDestinationFoldersDTO,
  TSyncDestinationsOfImportsDTO,
  TSyncPinnedImportDestinationsDTO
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
    | "findPinnedByEnvId"
    | "findPinnedReadingEnvironment"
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
    | "softDeletePinsByImportIds"
    | "restorePinsByImportIds"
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
  projectEnvDAL: Pick<TProjectEnvDALFactory, "findBySlugs" | "findById" | "findByIdForKeyShare" | "lockByProjectId">;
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
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiry">;
};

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
  secretChangeRequestService,
  keyStore
}: TSecretImportVersionServiceFactoryDep) => {
  const pinnedImportReader = pinnedImportReaderFactory({
    secretImportDAL,
    secretImportVersionDAL,
    folderDAL,
    secretChangePolicyService
  });
  const { findImportsHeldByChangePolicy } = pinnedImportReader;

  const $queueReconcileOfSource = async ({
    actor,
    projectId,
    sourceEnv,
    sourcePath,
    pickOnlyImportIds
  }: Pick<TCreatePinnedSecretImportDTO, "actor" | "projectId"> & {
    sourceEnv: { slug: string; name: string };
    sourcePath: string;
    pickOnlyImportIds?: string[];
  }) =>
    secretQueueService.reconcileSecretImportPins({
      secretPath: sourcePath,
      orgId: actor.org.id,
      projectId,
      environmentSlug: sourceEnv.slug,
      environmentName: sourceEnv.name,
      actorId: actor.principal.id,
      actor: actor.principal.type,
      pickOnlyImportIds
    });

  const $syncImportDestination = ({
    actor,
    projectId,
    environment,
    secretPath,
    environmentName
  }: Pick<TCreatePinnedSecretImportDTO, "actor" | "projectId" | "environment"> & {
    secretPath: string;
    environmentName: string;
  }) =>
    secretQueueService.syncSecrets(
      toImportDestinationSync({
        projectId,
        orgId: actor.org.id,
        actor: actor.principal.type,
        actorId: actor.principal.id,
        destinationFolder: { path: secretPath, environmentSlug: environment, environmentName }
      })
    );

  const $closedByUserId = ({ principal }: TCreatePinnedSecretImportDTO["actor"]) =>
    principal.type === ActorType.USER ? principal.id : null;

  const $holdSourceEnvironment = async (sourceEnv: { id: string; slug: string }, projectId: string, tx: Knex) => {
    const heldEnv = await projectEnvDAL.findByIdForKeyShare(sourceEnv.id, tx);
    if (!heldEnv) {
      throw new NotFoundError({
        message: `Environment with slug '${sourceEnv.slug}' in project with ID '${projectId}' not found`
      });
    }
  };

  const $replacePinsFromSource = async (
    {
      secretImport,
      source,
      projectId,
      actor
    }: Pick<TCreatePinnedSecretImportDTO, "actor" | "projectId"> & {
      secretImport: Pick<TSecretImports, "id" | "folderId" | "ignoreChangePolicy">;
      source: { environment: string; secretPath: string };
    },
    tx: Knex
  ) => {
    await secretChangeRequestService.closeImportPinChangeRequests(
      { secretImportId: secretImport.id, closedByUserId: $closedByUserId(actor) },
      tx
    );
    await secretImportVersionDAL.delete({ secretImportId: secretImport.id }, tx);
    const heldImports = await findImportsHeldByChangePolicy(
      [secretImport],
      { projectId, actor: actor.principal.type },
      tx
    );
    const isHeld = heldImports.has(secretImport.id);
    if (!isHeld) {
      await pinSourceVersions(
        {
          folderDAL,
          secretVersionV2BridgeDAL,
          secretImportVersionDAL,
          secretImportDAL,
          projectId,
          secretImportId: secretImport.id,
          source
        },
        tx
      );
    }
    return isHeld;
  };

  const $removePinnedImport = async (
    secretImport: Pick<TSecretImports, "id" | "folderId" | "position">,
    actor: TCreatePinnedSecretImportDTO["actor"],
    tx: Knex
  ) => {
    await secretChangeRequestService.closeImportPinChangeRequests(
      { secretImportId: secretImport.id, closedByUserId: $closedByUserId(actor) },
      tx
    );
    await secretImportDAL.delete({ folderId: secretImport.folderId, id: secretImport.id }, tx);
    await secretImportDAL.updateAllPosition(secretImport.folderId, secretImport.position, -1, 1, tx);
  };

  const $findTwinOfReplicatedImport = (
    { folderId, importEnv, importPath }: Pick<TSecretImports, "folderId" | "importEnv" | "importPath">,
    tx: Knex
  ) => secretImportDAL.findOne({ folderId, importEnv, importPath, isPinned: true }, tx);

  const deleteTwinOfReplicatedImport = async (
    { replicatedImport, actor }: TDeleteTwinOfReplicatedImportDTO,
    tx: Knex
  ) => {
    const twin = await $findTwinOfReplicatedImport(replicatedImport, tx);
    if (!twin) return null;
    await $removePinnedImport(twin, actor, tx);
    return twin;
  };

  const repointTwinOfReplicatedImport = async (
    { replicatedImport, sourceEnv, sourcePath, projectId, actor }: TRepointTwinOfReplicatedImportDTO,
    tx: Knex
  ) => {
    const twin = await $findTwinOfReplicatedImport(replicatedImport, tx);
    if (!twin) return null;
    await $holdSourceEnvironment(sourceEnv, projectId, tx);
    const isHeld = await $replacePinsFromSource(
      { secretImport: twin, source: { environment: sourceEnv.slug, secretPath: sourcePath }, projectId, actor },
      tx
    );
    await secretImportDAL.update(
      { id: twin.id, folderId: twin.folderId },
      {
        importEnv: sourceEnv.id,
        importPath: sourcePath,
        ...(isHeld && { replicationStatus: PINS_AWAITING_APPROVAL_STATUS, isReplicationSuccess: false })
      },
      tx
    );
    return {
      queueReconcileIfHeld: async () => {
        if (isHeld) await $queueReconcileOfSource({ actor, projectId, sourceEnv, sourcePath });
      }
    };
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
      await $holdSourceEnvironment(importEnv, projectId, tx);
      await assertImportsPerFolderWithinLimit(
        { resourceLimits, secretImportDAL },
        { folderId: folder.id, folderPath: secretPath },
        tx
      );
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
      const heldImports = await findImportsHeldByChangePolicy([doc], { projectId, actor: actor.principal.type }, tx);
      const isHeld = heldImports.has(doc.id);
      let createdImport = doc;
      if (isHeld) {
        [createdImport] = await secretImportDAL.update(
          { id: doc.id, folderId: folder.id },
          { replicationStatus: PINS_AWAITING_APPROVAL_STATUS, isReplicationSuccess: false },
          tx
        );
      } else {
        createdImport = await pinSourceVersions(
          {
            folderDAL,
            secretVersionV2BridgeDAL,
            secretImportVersionDAL,
            secretImportDAL,
            projectId,
            secretImportId: doc.id,
            source
          },
          tx
        );
      }
      await emitSecretImportModified(
        eventEmitter,
        {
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
    await $syncImportDestination({
      actor,
      projectId,
      environment,
      secretPath,
      environmentName: folder.environment.name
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
  }: TUpdateSecretImportDTO) => {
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
    let isReordered = false;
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
        await $holdSourceEnvironment(sourceEnv, projectId, tx);
        isRepointHeld = await $replacePinsFromSource({ secretImport: current, source, projectId, actor }, tx);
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
        isReordered = true;
      }

      if (!isSourceChanging && nextPosition === undefined) return current;

      const [doc] = await secretImportDAL.update(
        { id, folderId: folder.id },
        {
          position: nextPosition,
          importEnv: isSourceChanging ? sourceEnv.id : undefined,
          importPath: isSourceChanging ? sourcePath : undefined,
          ...(isRepointHeld && { replicationStatus: PINS_AWAITING_APPROVAL_STATUS, isReplicationSuccess: false })
        },
        tx
      );
      await emitSecretImportModified(
        eventEmitter,
        {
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
    if (isSourceChanging || isReordered) {
      await $syncImportDestination({
        actor,
        projectId,
        environment,
        secretPath,
        environmentName: folder.environment.name
      });
    }
    await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId);
    return { ...updatedSecImport, importEnv: sourceEnv };
  };

  const deleteImport = async ({ path: secretPath, environment, projectId, actor, id }: TDeleteSecretImportDTO) => {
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
      await $removePinnedImport(current, actor, tx);
      await emitSecretImportModified(
        eventEmitter,
        {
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

    await $syncImportDestination({
      actor,
      projectId,
      environment,
      secretPath,
      environmentName: folder.environment.name
    });
    await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId);
    return secImport;
  };

  const holdImportPinsForApproval = async (
    {
      secretImportId,
      policyId,
      destinationFolder,
      projectId,
      actor,
      actorId,
      actorOrgId,
      isSourceDeleted = false
    }: THoldImportPinsForApprovalDTO,
    tx: Knex
  ) => {
    await folderDAL.lockFoldersForNoKeyUpdate([destinationFolder.id], tx);
    const secretImport = await secretImportDAL.findOne({ id: secretImportId, folderId: destinationFolder.id }, tx);
    if (!secretImport?.isPinned) return null;

    const [sourceFolder] = isSourceDeleted
      ? []
      : await folderDAL.findByManySecretPath(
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
      await secretImportDAL.updateById(secretImportId, toPinStatus(replicationStatus), tx);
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

    const lockedImports = await $tryLockImportsForSecretWrite(directImports, tx);
    const heldImports = await findImportsHeldByChangePolicy(lockedImports, policyScope, tx);
    const freeImports = lockedImports.filter(({ id }) => !heldImports.has(id));
    if (!freeImports.length) return [];
    return secretImportVersionDAL.pinLatestVersionsToDirectImports(
      {
        sourceFolderId: sourceFolder.id,
        importEnv: sourceFolder.envId,
        importPath: sourceFolder.path,
        secretImportIds: freeImports.map(({ id }) => id),
        secretIds
      },
      tx
    );
  };

  const $findWritableImportIdsPinningSecrets = async (secretIds: string[], policyScope: TPinPolicyScope, tx: Knex) => {
    const pinningImports = await secretImportVersionDAL.findImportsPinningSecretIds(secretIds, tx);
    if (!pinningImports.length) return [];
    const lockedImports = await $tryLockImportsForSecretWrite(pinningImports, tx);
    if (!lockedImports.length) return [];
    const lockedImportIds = new Set(lockedImports.map(({ id }) => id));
    const heldImports = await findImportsHeldByChangePolicy(lockedImports, policyScope, tx);

    const blockedImportIds = new Set(
      pinningImports.flatMap(({ id }) => (heldImports.has(id) || !lockedImportIds.has(id) ? [id] : []))
    );
    const unblockedImports = pinningImports.filter(({ id }) => !blockedImportIds.has(id));
    if (blockedImportIds.size && unblockedImports.length) {
      const sourceFolders = await folderDAL.findByManySecretPath(
        unblockedImports.map(({ importEnv, importPath }) => ({ envId: importEnv, secretPath: importPath })),
        tx
      );
      const sourceFolderIdByImportId = new Map(
        unblockedImports.map(({ id }, index) => [id, sourceFolders[index]?.id] as const)
      );
      const blockedSourceFolderIds = new Set(
        pinningImports.flatMap(({ id, folderId }) => (blockedImportIds.has(id) ? [folderId] : []))
      );
      for (let pass = 0; pass < unblockedImports.length; pass += 1) {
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
    return pinningImports.flatMap(({ id }) => (blockedImportIds.has(id) ? [] : [id]));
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
    { sourcePaths, projectId, actor }: TReconcilePinsOfSourcePathsDTO,
    tx: Knex
  ) => {
    const pinWriteActor = {
      projectId,
      actor: actor.principal.type,
      actorId: actor.principal.id,
      actorOrgId: actor.org.id
    };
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

    const heldImports = await findImportsHeldByChangePolicy(lockedImports, pinWriteActor, tx);
    const importsLeftToWorker = [...busyImports, ...lockedImports.filter(({ id }) => heldImports.has(id))];
    if (importsLeftToWorker.length) {
      await runAfterCommit(tx, () => $queueReconcileOfImportsLeftToWorker(importsLeftToWorker, pinWriteActor));
    }

    const freeImports = lockedImports.filter(({ id }) => !heldImports.has(id));
    const sourceFolders = await folderDAL.findByManySecretPath(
      freeImports.map(({ importEnv, importPath }) => ({ envId: importEnv, secretPath: importPath })),
      tx
    );
    const sourcePinsByFolderId = new Map<string | undefined, TSourcePin[]>();
    const changedImportIds: string[] = [];
    /* eslint-disable no-await-in-loop */
    for (const [index, freeImport] of freeImports.entries()) {
      const sourceFolderId = sourceFolders[index]?.id;
      let sourcePins = sourcePinsByFolderId.get(sourceFolderId);
      if (!sourcePins) {
        sourcePins = await resolveSourcePins({ secretVersionV2BridgeDAL, secretImportVersionDAL, sourceFolderId }, tx);
        sourcePinsByFolderId.set(sourceFolderId, sourcePins);
      }
      const { upsertedCount, deletedCount } = await reconcileImportPins(
        { secretImportVersionDAL, secretImportId: freeImport.id, sourcePins },
        tx
      );
      if (upsertedCount + deletedCount > 0) changedImportIds.push(freeImport.id);
    }
    /* eslint-enable no-await-in-loop */
    return changedImportIds;
  };

  const $syncDestinationFolders = async ({
    projectId,
    orgId,
    actor,
    actorId,
    folderIds
  }: TSyncDestinationFoldersDTO) => {
    if (!folderIds.length) return [];
    try {
      const destinationFolders = (await folderDAL.findSecretPathByFolderIds(projectId, unique(folderIds))).flatMap(
        (destinationFolder) => (destinationFolder ? [destinationFolder] : [])
      );
      const results = await Promise.allSettled(
        destinationFolders.map((destinationFolder) =>
          secretQueueService.syncSecrets({
            ...toImportDestinationSync({ projectId, orgId, actor, actorId, destinationFolder }),
            _depth: 1
          })
        )
      );
      return results.flatMap((result, index) => {
        if (result.status !== "rejected") return [];
        logger.error(
          result.reason,
          `Failed to sync a pinned import destination after its pins changed [projectId=${projectId}]`
        );
        return [destinationFolders[index].id];
      });
    } catch (error) {
      logger.error(
        error,
        `Failed to sync pinned import destinations after their pins changed [projectId=${projectId}]`
      );
      return unique(folderIds);
    }
  };

  const $syncDestinationsOfImports = async ({ secretImports, ...syncScope }: TSyncDestinationsOfImportsDTO) => {
    const unsyncedFolderIds = new Set(
      await $syncDestinationFolders({ ...syncScope, folderIds: secretImports.map(({ folderId }) => folderId) })
    );
    const unsyncedImportIds = secretImports.flatMap(({ id, folderId }) =>
      unsyncedFolderIds.has(folderId) ? [id] : []
    );
    if (!unsyncedImportIds.length) return;
    try {
      await secretImportDAL.update(
        { $in: { id: unsyncedImportIds }, replicationStatus: null },
        toPinStatus(PIN_DESTINATION_SYNC_FAILED_STATUS)
      );
    } catch (error) {
      logger.error(
        error,
        `Failed to record the pinned imports whose destinations were not synced [projectId=${syncScope.projectId}]`
      );
    }
  };

  const syncPinnedImportDestinations = async ({
    secretImportIds,
    projectId,
    actor
  }: TSyncPinnedImportDestinationsDTO) => {
    const importIds = unique(secretImportIds);
    if (!importIds.length) return;
    try {
      const secretImports = await secretImportDAL.findByIds(importIds);
      await $syncDestinationsOfImports({
        projectId,
        orgId: actor.org.id,
        actor: actor.principal.type,
        actorId: actor.principal.id,
        secretImports
      });
    } catch (error) {
      logger.error(
        error,
        `Failed to sync pinned import destinations after their pins changed [projectId=${projectId}]`
      );
    }
  };

  // This avoids a deadlock. Deleting or restoring an environment locks its row, and secret writes lock that row and the
  // cache version row in either order, so the cache is only invalidated once the environment's transaction commits.
  const $invalidateSecretCacheAfterCommit = (projectId: string, tx: Knex) =>
    runAfterCommit(tx, async () => {
      try {
        await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId);
      } catch (error) {
        logger.error(
          error,
          `Failed to invalidate the secret cache after an environment was deleted or restored [projectId=${projectId}]`
        );
      }
    });

  const softDeletePinsOfEnvironment = async (
    { projectId, orgId, envId, actor, actorId }: TSoftDeletePinsOfEnvironmentDTO,
    tx: Knex
  ) => {
    const readingImports = await secretImportDAL.findPinnedReadingEnvironment(envId, tx);
    const lockedFolderIds = new Set(readingImports.map(({ folderId }) => folderId));
    await folderDAL.lockFoldersForNoKeyUpdate(Array.from(lockedFolderIds), tx);
    await projectEnvDAL.lockByProjectId(projectId, tx);

    let currentImports = await secretImportDAL.findPinnedReadingEnvironment(envId, tx);
    const unlockedFolderIds = unique(currentImports.map(({ folderId }) => folderId)).filter(
      (folderId) => !lockedFolderIds.has(folderId)
    );
    if (unlockedFolderIds.length) {
      const lateFolders = await folderDAL.tryLockFoldersForNoKeyUpdate(unlockedFolderIds, tx);
      if (lateFolders.length < unlockedFolderIds.length) {
        throw new ConflictError({
          message: "A secret import that reads this environment is being changed. Try deleting the environment again."
        });
      }
      currentImports = await secretImportDAL.findPinnedReadingEnvironment(envId, tx);
    }
    if (!currentImports.length) return;

    const heldImports = await findImportsHeldByChangePolicy(currentImports, { projectId, actor }, tx);
    for (const [secretImportId, heldImport] of heldImports) {
      // eslint-disable-next-line no-await-in-loop
      await holdImportPinsForApproval(
        { ...heldImport, secretImportId, projectId, actor, actorId, actorOrgId: orgId, isSourceDeleted: true },
        tx
      );
    }
    const softDeletedImportIds = new Set(
      await secretImportVersionDAL.softDeletePinsByImportIds(
        currentImports.flatMap(({ id }) => (heldImports.has(id) ? [] : [id])),
        tx
      )
    );

    // after commit, to avoid a deadlock with secret writes
    await $invalidateSecretCacheAfterCommit(projectId, tx);
    const folderIds = currentImports.flatMap(({ id, folderId }) => (softDeletedImportIds.has(id) ? [folderId] : []));
    await runAfterCommit(tx, () => $syncDestinationFolders({ projectId, orgId, actor, actorId, folderIds }));
  };

  const restorePinsOfEnvironment = async (
    { projectId, orgId, environment, actor, actorId }: TRestorePinsOfEnvironmentDTO,
    tx: Knex
  ) => {
    const readingImports = await secretImportDAL.findPinnedReadingEnvironment(environment.id, tx);
    if (!readingImports.length) return;

    await folderDAL.lockFoldersForNoKeyUpdate(unique(readingImports.map(({ folderId }) => folderId)), tx);
    const restoredImportIds = new Set(
      await secretImportVersionDAL.restorePinsByImportIds(
        readingImports.map(({ id }) => id),
        tx
      )
    );

    // after commit, to avoid a deadlock with secret writes
    await $invalidateSecretCacheAfterCommit(projectId, tx);
    const restoredImports = readingImports.filter(({ id }) => restoredImportIds.has(id));
    const sourcePaths = unique(readingImports.map(({ importPath }) => importPath));
    await runAfterCommit(tx, async () => {
      await $syncDestinationsOfImports({ projectId, orgId, actor, actorId, secretImports: restoredImports });
      try {
        for (const secretPath of sourcePaths) {
          // eslint-disable-next-line no-await-in-loop
          await secretQueueService.reconcileSecretImportPins({
            projectId,
            orgId,
            secretPath,
            environmentSlug: environment.slug,
            environmentName: environment.name,
            actor,
            actorId
          });
        }
      } catch (error) {
        logger.error(
          error,
          `Failed to queue the pin reconcile of imports reading a restored environment [projectId=${projectId}] [envId=${environment.id}]`
        );
      }
    });
  };

  const releasePinsOfDeletedEnvironment = async (
    { projectId, orgId, envId, actor, actorId, closedByUserId }: TReleasePinsOfDeletedEnvironmentDTO,
    tx: Knex
  ) => {
    const goneImports = await secretImportDAL.findPinnedByEnvId(envId, tx);
    const readingImports = await secretImportDAL.findPinnedReadingEnvironment(envId, tx);

    await folderDAL.lockFoldersForUpdate(unique(goneImports.map(({ folderId }) => folderId)), tx);
    for (const { id } of goneImports) {
      // eslint-disable-next-line no-await-in-loop
      await secretChangeRequestService.closeImportPinChangeRequests({ secretImportId: id, closedByUserId }, tx);
    }

    // after commit, to avoid a deadlock with secret writes
    await $invalidateSecretCacheAfterCommit(projectId, tx);

    if (actor === ActorType.PLATFORM) return;
    const folderIds = readingImports.map(({ folderId }) => folderId);
    await runAfterCommit(tx, () => $syncDestinationFolders({ projectId, orgId, actor, actorId, folderIds }));
  };

  const resyncImport = async ({ actor, projectId, permission, secretImport }: TResyncPinnedSecretImportDTO) => {
    SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
      environment: secretImport.importEnv.slug,
      secretPath: secretImport.importPath
    });

    await projectDAL.checkProjectUpgradeStatus(projectId);

    await keyStore.setItemWithExpiry(
      KeyStorePrefixes.SecretImportReplicationRunning(secretImport.id),
      KeyStoreTtls.SecretImportReplicationRunningInSeconds,
      SECRET_IMPORT_REPLICATION_QUEUED
    );
    await $queueReconcileOfSource({
      actor,
      projectId,
      sourceEnv: secretImport.importEnv,
      sourcePath: secretImport.importPath,
      pickOnlyImportIds: [secretImport.id]
    });

    return { message: "replication started" };
  };

  return {
    createImport,
    updateImport,
    deleteImport,
    deleteTwinOfReplicatedImport,
    repointTwinOfReplicatedImport,
    resyncImport,
    getSecretsFromPinnedImports: pinnedImportReader.getSecretsFromPinnedImports,
    findUnpinnedImportsInPinnedChains: pinnedImportReader.findUnpinnedImportsInPinnedChains,
    holdImportPinsForApproval,
    findImportsHeldByChangePolicy,
    pinCreatedSecrets,
    movePinsOfUpdatedSecrets,
    removePinsOfDeletedSecrets,
    reconcilePinsOfSourcePaths,
    syncPinnedImportDestinations,
    softDeletePinsOfEnvironment,
    restorePinsOfEnvironment,
    releasePinsOfDeletedEnvironment
  };
};
