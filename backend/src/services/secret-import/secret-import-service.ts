import path from "node:path";

import { Knex } from "knex";

import { ProjectVersion, TableName } from "@app/db/schemas";
import { EventModificationType } from "@app/domains/platform/events/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { SecretReadAccess, TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { ProjectEvents } from "@app/ee/services/project-events/project-events-types";
import { TSecretChangePolicyServiceFactory } from "@app/ee/services/secret-change-policy/secret-change-policy-service";
import { SECRET_IMPORT_REPLICATION_QUEUED } from "@app/ee/services/secret-replication/secret-replication-constants";
import { getReplicationFolderName } from "@app/ee/services/secret-replication/secret-replication-fns";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { unique } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { getResourceLimits } from "@app/lib/resource-limits";

import { TOrgDALFactory } from "../org/org-dal";
import { TProjectBotServiceFactory } from "../project-bot/project-bot-service";
import { TProjectEnvDALFactory } from "../project-env/project-env-dal";
import { TProjectFolderGrantDALFactory } from "../project-folder-grant/project-folder-grant-dal";
import { TProjectDALFactory } from "../project/project-dal";
import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { FolderModifiedEventV1 } from "../secret-folder/secret-folder-events";
import { TSecretImportVersionDALFactory } from "../secret-import-version/secret-import-version-dal";
import { TSecretImportVersionServiceFactory } from "../secret-import-version/secret-import-version-service";
import { TSecretV2BridgeDALFactory } from "../secret-v2-bridge/secret-v2-bridge-dal";
import { recursivelyGetSecretPaths } from "../secret-v2-bridge/secret-v2-bridge-fns";
import { TSecretDALFactory } from "../secret/secret-dal";
import { decryptSecretRaw } from "../secret/secret-fns";
import { TSecretQueueFactory } from "../secret/secret-queue";
import { TSecretImportDALFactory } from "./secret-import-dal";
import {
  assertImportsPerFolderWithinLimit,
  assertSourceNotImported,
  countImportedSecrets,
  emitSecretImportModified,
  fnSecretsFromImports,
  fnSecretsV2FromImports,
  getImportedSecretsSizeKey
} from "./secret-import-fns";
import {
  TCreateSecretImportDTO,
  TDeleteSecretImportDTO,
  TGetSecretImportByIdDTO,
  TGetSecretImportsDTO,
  TGetSecretsFromImportDTO,
  TResyncSecretImportReplicationDTO,
  TUpdateSecretImportDTO
} from "./secret-import-types";

type TSecretImportServiceFactoryDep = {
  secretImportDAL: TSecretImportDALFactory;
  secretChangePolicyService: Pick<TSecretChangePolicyServiceFactory, "getSecretApprovalPolicy">;
  folderDAL: TSecretFolderDALFactory;
  eventEmitter: TEventEmitter;
  secretDAL: Pick<TSecretDALFactory, "find">;
  secretV2BridgeDAL: Pick<
    TSecretV2BridgeDALFactory,
    "find" | "findByFolderIds" | "invalidateSecretCacheByProjectId" | "countKeysNotInFolder"
  >;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
  projectBotService: Pick<TProjectBotServiceFactory, "getBotKey">;
  projectDAL: Pick<TProjectDALFactory, "checkProjectUpgradeStatus" | "findById">;
  projectEnvDAL: TProjectEnvDALFactory;
  projectFolderGrantDAL: Pick<TProjectFolderGrantDALFactory, "findOne" | "find">;
  orgDAL: Pick<TOrgDALFactory, "findOrgById">;
  secretsPermissionService: TSecretsPermissionService;
  secretQueueService: Pick<TSecretQueueFactory, "syncSecrets" | "replicateSecrets">;
  licenseService: TLicenseService;
  kmsDataKeyService: TKmsDataKeyService;
  secretImportVersionService: Pick<
    TSecretImportVersionServiceFactory,
    | "createImport"
    | "updateImport"
    | "deleteImport"
    | "deleteTwinOfReplicatedImport"
    | "repointTwinOfReplicatedImport"
    | "resyncImport"
    | "getSecretsFromPinnedImports"
    | "findUnpinnedImportsInPinnedChains"
    | "findImportsHeldByChangePolicy"
  >;
  secretImportVersionDAL: Pick<TSecretImportVersionDALFactory, "countPinnedKeysNotInDestination">;
};

const ERR_SEC_IMP_NOT_FOUND = new BadRequestError({ message: "Secret import not found" });
const ERR_NON_REPLICATION_IMPORT_UNDER_POLICY = (policyName: string) =>
  new BadRequestError({
    message: `The change policy '${policyName}' requires approval for imported secrets in this folder, so imports from this project must respect approval policies. Create an import that respects approval policies instead.`
  });

export type TSecretImportServiceFactory = ReturnType<typeof secretImportServiceFactory>;

export const secretImportServiceFactory = ({
  secretImportDAL,
  secretChangePolicyService,
  eventEmitter,
  projectEnvDAL,
  projectFolderGrantDAL,
  orgDAL,
  secretsPermissionService,
  folderDAL,
  projectDAL,
  secretDAL,
  secretQueueService,
  licenseService,
  projectBotService,
  secretV2BridgeDAL,
  kmsDataKeyService,
  keyStore,
  secretImportVersionService,
  secretImportVersionDAL
}: TSecretImportServiceFactoryDep) => {
  const $annotateCrossProjectImports = async <
    T extends { id: string; importEnv: { id: string; projectId?: string | null }; importPath: string }
  >(
    imports: T[],
    projectId: string,
    actorOrgId: string
  ): Promise<(T & { isAccessRevoked: boolean })[]> => {
    const crossProject = imports.filter((imp) => imp.importEnv.projectId !== projectId);
    if (!crossProject.length) return imports.map((imp) => ({ ...imp, isAccessRevoked: false }));

    // If org-level toggle is disabled, strip cross-project imports entirely
    const org = await orgDAL.findOrgById(actorOrgId);
    if (!(org?.allowCrossProjectSecretSharing ?? false)) {
      return imports
        .filter((imp) => imp.importEnv.projectId === projectId)
        .map((imp) => ({ ...imp, isAccessRevoked: false }));
    }

    const sourceFolders = await folderDAL.findByManySecretPath(
      crossProject.map((imp) => ({ envId: imp.importEnv.id, secretPath: imp.importPath }))
    );
    const grantedFolderIds = new Set<string>();
    const validSourceFolderIds = sourceFolders.filter(Boolean).map((f) => f!.id);
    if (validSourceFolderIds.length) {
      const grants = await projectFolderGrantDAL.find({
        $in: { sourceFolderId: validSourceFolderIds },
        targetProjectId: projectId
      });
      grants.forEach((g) => grantedFolderIds.add(g.sourceFolderId));
    }

    const revokedIds = new Set(
      crossProject
        .filter((_, idx) => {
          const folder = sourceFolders[idx];
          return !folder || !grantedFolderIds.has(folder.id);
        })
        .map((imp) => imp.id)
    );

    return imports.map((imp) => ({ ...imp, isAccessRevoked: revokedIds.has(imp.id) }));
  };

  // a rename can carry the folder under a policy between the request's first read and the write. renames lock every
  // folder they move, so locking this one orders the two, and the path read after the lock is where the import lands.
  // a rename that commits after this transaction sees the import and refuses itself (findDirectImportEnteringEnforcedPath).
  const $assertDirectImportAllowedInFolder = async (
    projectId: string,
    environment: string,
    folderId: string,
    tx: Knex
  ) => {
    await folderDAL.lockFoldersForUpdate([folderId], tx);
    const [folderWithPath] = await folderDAL.findSecretPathByFolderIds(projectId, [folderId], tx);
    if (!folderWithPath) {
      throw new NotFoundError({ message: `Failed to retrieve path for folder with ID '${folderId}'` });
    }
    const policy = await secretChangePolicyService.getSecretApprovalPolicy(
      projectId,
      environment,
      folderWithPath.path,
      tx
    );
    if (policy?.enforceOnSecretImports) throw ERR_NON_REPLICATION_IMPORT_UNDER_POLICY(policy.name);
  };

  const createImport = async ({
    environment,
    data,
    actor,
    projectId,
    isReplication,
    path: secretPath
  }: TCreateSecretImportDTO) => {
    if (isReplication && (data.sourceProjectId ?? projectId) === projectId) {
      const project = await requestMemoize(requestMemoKeys.projectFindById(projectId), () =>
        projectDAL.findById(projectId)
      );
      if (!project) {
        throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });
      }
      if (project.version !== ProjectVersion.V3) {
        throw new BadRequestError({
          message:
            "Replicated secret imports need an upgraded project. Upgrade the project from its overview page, or create the import without replication."
        });
      }
      return secretImportVersionService.createImport({ environment, data, actor, projectId, path: secretPath });
    }

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    // check if user has permission to import into destination path
    permission.assert({
      action: ProjectPermissionActions.Create,
      subject: ProjectPermissionSub.SecretImports,
      fields: { environment, secretPath }
    });

    const sourceProjectId = data.sourceProjectId ?? projectId;
    const isCrossProjectImport = sourceProjectId !== projectId;

    if (isCrossProjectImport) {
      const plan = await licenseService.getPlan(actor.org.id);
      const org = await orgDAL.findOrgById(actor.org.id);
      if (!plan.has(PlanFeature.CrossProjectSecretSharing) || !org?.allowCrossProjectSecretSharing) {
        throw new ForbiddenRequestError({
          message: "Cross-project secret sharing is not enabled for this organization"
        });
      }

      const sourceProject = await requestMemoize(requestMemoKeys.projectFindById(sourceProjectId), () =>
        projectDAL.findById(sourceProjectId)
      );
      if (!sourceProject || sourceProject.orgId !== actor.org.id) {
        throw new NotFoundError({ message: "Source project not found" });
      }

      const importFolder = await folderDAL.findBySecretPath(sourceProjectId, data.environment, data.path);
      if (!importFolder) {
        throw new NotFoundError({ message: "Source project not found" });
      }

      const grant = await projectFolderGrantDAL.findOne({
        sourceFolderId: importFolder.id,
        targetProjectId: projectId
      });
      if (!grant) {
        throw new ForbiddenRequestError({
          message: "No project grant found allowing this cross-project import"
        });
      }
    } else {
      // check if user has permission to import from target path
      SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
        environment: data.environment,
        secretPath: data.path
      });
    }

    if (isReplication && isCrossProjectImport) {
      throw new BadRequestError({
        message: "Replication is not supported for cross-project imports"
      });
    }

    await projectDAL.checkProjectUpgradeStatus(projectId);

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`
      });

    const [importEnv] = await projectEnvDAL.findBySlugs(sourceProjectId, [data.environment]);
    if (!importEnv) {
      throw new NotFoundError({
        error: `Imported environment with slug '${data.environment}' in project with ID '${sourceProjectId}' not found`
      });
    }

    if (!isCrossProjectImport && environment === data.environment && secretPath === data.path) {
      throw new BadRequestError({ message: "Cyclic import not allowed" });
    }

    const sourceFolder = await folderDAL.findBySecretPath(sourceProjectId, data.environment, data.path);
    if (sourceFolder) {
      const existingImport = await secretImportDAL.findOne({
        folderId: sourceFolder.id,
        importEnv: folder.environment.id,
        importPath: secretPath
      });
      if (existingImport) throw new BadRequestError({ message: `Cyclic import not allowed` });
    }

    const resourceLimits = await getResourceLimits(licenseService, actor.org.id);
    const secImport = await secretImportDAL.transaction(async (tx) => {
      await assertSourceNotImported(
        { folderDAL, secretImportDAL },
        {
          folderId: folder.id,
          folderPath: secretPath,
          sourceEnv: importEnv,
          sourcePath: data.path,
          isReplication: false
        },
        tx
      );
      await assertImportsPerFolderWithinLimit(
        { resourceLimits, secretImportDAL },
        { folderId: folder.id, folderPath: secretPath },
        tx
      );
      if (!isCrossProjectImport) {
        await $assertDirectImportAllowedInFolder(projectId, environment, folder.id, tx);
      }
      const lastPos = await secretImportDAL.findLastImportPosition(folder.id, tx);
      const doc = await secretImportDAL.create(
        {
          folderId: folder.id,
          position: lastPos + 1,
          importEnv: importEnv.id,
          importPath: data.path,
          isReplication: false,
          ignoreChangePolicy: true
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
          modificationType: EventModificationType.Created
        },
        tx
      );
      return doc;
    });

    // TODO: check if I need to change anything here.
    await secretQueueService.syncSecrets({
      secretPath,
      orgId: actor.org.id,
      projectId,
      environmentSlug: environment,
      environmentName: folder.environment.name,
      actorId: actor.principal.id,
      actor: actor.principal.type,
      events: [
        {
          type: ProjectEvents.SecretImportMutation,
          projectId,
          secretPath,
          environment
        }
      ]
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

    const secImpDoc = await secretImportDAL.findOne({ folderId: folder.id, id });
    if (!secImpDoc) throw ERR_SEC_IMP_NOT_FOUND;

    if (secImpDoc.isPinned) {
      return secretImportVersionService.updateImport({ path: secretPath, environment, projectId, actor, data, id });
    }

    const importedEnv = data.environment // this is get env information of new one or old one
      ? (await projectEnvDAL.findBySlugs(projectId, [data.environment]))?.[0]
      : await projectEnvDAL.findById(secImpDoc.importEnv);
    if (!importedEnv) {
      throw new NotFoundError({
        error: `Imported environment with slug '${data.environment}' in project with ID '${projectId}' not found`
      });
    }

    const isSourceChanging =
      (data.environment !== undefined && importedEnv.id !== secImpDoc.importEnv) ||
      (data.path !== undefined && data.path !== secImpDoc.importPath);

    // check if user has permission to import from target path when source is changing
    if (data.environment || data.path) {
      const newSourcePath = data.path || secImpDoc.importPath;
      SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
        environment: importedEnv.slug,
        secretPath: newSourcePath
      });
    }

    const sourceFolder = await folderDAL.findBySecretPath(
      projectId,
      importedEnv.slug,
      data.path || secImpDoc.importPath
    );
    if (sourceFolder) {
      const existingImport = await secretImportDAL.findOne({
        folderId: sourceFolder.id,
        importEnv: folder.environment.id,
        importPath: secretPath
      });
      if (existingImport) throw new BadRequestError({ message: "Cyclic import not allowed" });
    }

    const twinRepoint: { queueReconcileIfHeld?: () => Promise<void> } = {};
    const updatedSecImport = await secretImportDAL.transaction(async (tx) => {
      await folderDAL.lockFoldersForUpdate([folder.id], tx);
      if (data.environment || data.path) {
        // The row read before the transaction can come from a lagging replica, and the write below keeps whichever of
        // environment and path the request leaves out, so the source it will save is read here, after the lock.
        const current = await secretImportDAL.findOne({ folderId: folder.id, id }, tx);
        if (!current) throw ERR_SEC_IMP_NOT_FOUND;
        const nextEnvId = data.environment ? importedEnv.id : current.importEnv;
        const nextPath = data.path || current.importPath;
        const nextEnv = nextEnvId === importedEnv.id ? importedEnv : await projectEnvDAL.findById(nextEnvId, tx);
        if (nextEnv && (nextEnvId !== current.importEnv || nextPath !== current.importPath)) {
          await assertSourceNotImported(
            { folderDAL, secretImportDAL },
            {
              folderId: folder.id,
              folderPath: secretPath,
              sourceEnv: nextEnv,
              sourcePath: nextPath,
              isReplication: Boolean(current.isReplication),
              excludeImportId: id
            },
            tx
          );
        }
      }
      if (isSourceChanging && !secImpDoc.isReplication && importedEnv.projectId === projectId) {
        await $assertDirectImportAllowedInFolder(projectId, environment, folder.id, tx);
      }
      const secImp = await secretImportDAL.findOne({ folderId: folder.id, id }, tx);
      if (!secImp) throw ERR_SEC_IMP_NOT_FOUND;

      let finalPosition = data.position;

      if (data.position) {
        if (secImp.isReplication) {
          const replicationFolderPath = path.join(secretPath, getReplicationFolderName(secImp.id));
          const reservedImport = await secretImportDAL.findOne({
            folderId: folder.id,
            importEnv: folder.environment.id,
            importPath: replicationFolderPath,
            isReserved: true
          });

          const pairIds = new Set([secImp.id, ...(reservedImport ? [reservedImport.id] : [])]);

          // Fetch all imports for this folder in position order.
          const allImports = await secretImportDAL.findIncludingExpired(folder.id, tx);
          const otherImports = allImports
            .filter((imp) => !pairIds.has(imp.id))
            .sort((a, b) => Number(a.position) - Number(b.position));

          // Determine where in the compacted list to insert the pair.
          // data.position is the DB position of the displaced item in the original ordering.
          let insertIndex = otherImports.length;
          if (data.position > secImp.position) {
            // Moving forward: pair goes after the displaced item
            const idx = otherImports.findIndex((imp) => Number(imp.position) === data.position);
            if (idx !== -1) insertIndex = idx + 1;
          } else {
            // Moving backward: pair goes before the displaced item
            const idx = otherImports.findIndex((imp) => Number(imp.position) === data.position);
            if (idx !== -1) insertIndex = idx;
          }

          // Build new positions for all imports: other imports get sequential positions
          // with a 2-slot gap at insertIndex for the replication pair.
          const positionUpdates: { id: string; position: number }[] = [];
          let nextPos = 1;
          for (let i = 0; i < otherImports.length; i += 1) {
            if (i === insertIndex) nextPos += 2;
            positionUpdates.push({ id: otherImports[i].id, position: nextPos });
            nextPos += 1;
          }

          // The pair occupies the 2-slot gap at insertIndex + 1.
          finalPosition = insertIndex + 1;
          positionUpdates.push({ id: secImp.id, position: finalPosition });
          if (reservedImport) {
            positionUpdates.push({ id: reservedImport.id, position: finalPosition + 1 });
          }

          // Apply all position changes atomically to avoid unique constraint violations.
          await secretImportDAL.bulkUpdatePosition(positionUpdates, tx);
        } else {
          await secretImportDAL.updateAllPosition(folder.id, secImp.position, data.position, 1, tx);
        }
      } else if (secImp.isReplication) {
        const replicationFolderPath = path.join(secretPath, getReplicationFolderName(secImp.id));
        await secretImportDAL.update(
          {
            folderId: folder.id,
            importEnv: folder.environment.id,
            importPath: replicationFolderPath,
            isReserved: true
          },
          { position: undefined },
          tx
        );
      }

      const [doc] = await secretImportDAL.update(
        { id, folderId: folder.id },
        {
          position: finalPosition,
          importEnv: data?.environment ? importedEnv.id : undefined,
          importPath: data?.path
        },
        tx
      );
      const nextSourceEnvId = data.environment ? importedEnv.id : secImp.importEnv;
      const nextSourcePath = data.path || secImp.importPath;
      if (secImp.isReplication && (nextSourceEnvId !== secImp.importEnv || nextSourcePath !== secImp.importPath)) {
        const sourceEnv =
          nextSourceEnvId === importedEnv.id ? importedEnv : await projectEnvDAL.findById(nextSourceEnvId, tx);
        if (!sourceEnv) {
          throw new NotFoundError({
            error: `Imported environment with ID '${nextSourceEnvId}' in project with ID '${projectId}' not found`
          });
        }
        const repointedTwin = await secretImportVersionService.repointTwinOfReplicatedImport(
          { replicatedImport: secImp, sourceEnv, sourcePath: nextSourcePath, projectId, actor },
          tx
        );
        twinRepoint.queueReconcileIfHeld = repointedTwin?.queueReconcileIfHeld;
      }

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

    await twinRepoint.queueReconcileIfHeld?.();
    await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId);
    return { ...updatedSecImport, importEnv: importedEnv };
  };

  const deleteImport = async ({ path: secretPath, environment, projectId, actor, id }: TDeleteSecretImportDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    permission.assert({
      action: ProjectPermissionActions.Delete,
      subject: ProjectPermissionSub.SecretImports,
      fields: { environment, secretPath }
    });

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`
      });

    const secImport = await secretImportDAL.transaction(async (tx) => {
      await folderDAL.lockFoldersForUpdate([folder.id], tx);
      const target = await secretImportDAL.findOne({ folderId: folder.id, id }, tx);
      if (target?.isPinned) return null;

      const [doc] = await secretImportDAL.delete({ folderId: folder.id, id }, tx);
      if (!doc) throw new NotFoundError({ message: `Secret import with folder ID '${id}' not found` });
      if (doc.isReplication) {
        const replicationFolderPath = path.join(secretPath, getReplicationFolderName(doc.id));
        const replicatedFolder = await folderDAL.findBySecretPath(projectId, environment, replicationFolderPath, tx);
        let deletedReservedImports: unknown[] = [];
        if (replicatedFolder) {
          deletedReservedImports = await secretImportDAL.delete(
            {
              folderId: folder.id,
              importEnv: folder.environment.id,
              importPath: replicationFolderPath,
              isReserved: true
            },
            tx
          );
          await folderDAL.deleteById(replicatedFolder.id, tx);
          await eventEmitter.emit(
            [
              FolderModifiedEventV1.build({
                folderId: replicatedFolder.id,
                projectId,
                environment,
                secretPath: replicatedFolder.path,
                modificationType: EventModificationType.Deleted
              })
            ],
            tx
          );
        }
        await secretImportDAL.updateAllPosition(folder.id, doc.position, -1, 1 + deletedReservedImports.length, tx);
        await secretImportVersionService.deleteTwinOfReplicatedImport({ replicatedImport: doc, actor }, tx);
      } else {
        await secretImportDAL.updateAllPosition(folder.id, doc.position, -1, 1, tx);
      }

      await emitSecretImportModified(
        eventEmitter,
        {
          secretImportId: doc.id,
          projectId,
          environment,
          secretPath: folder.path,
          modificationType: EventModificationType.Deleted
        },
        tx
      );

      const importEnv = await projectEnvDAL.findById(doc.importEnv);
      if (!importEnv) {
        throw new NotFoundError({
          error: `Imported environment with ID '${doc.importEnv}' in project with ID '${projectId}' not found`
        });
      }
      return { ...doc, importEnv };
    });
    if (!secImport) {
      return secretImportVersionService.deleteImport({ path: secretPath, environment, projectId, actor, id });
    }

    await secretQueueService.syncSecrets({
      secretPath,
      orgId: actor.org.id,
      projectId,
      environmentSlug: environment,
      environmentName: folder.environment.name,
      actor: actor.principal.type,
      actorId: actor.principal.id,
      events: [
        {
          type: ProjectEvents.SecretImportMutation,
          projectId,
          secretPath,
          environment
        }
      ]
    });

    await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId);
    return secImport;
  };

  const resyncSecretImportReplication = async ({
    environment,
    actor,
    projectId,
    path: secretPath,
    id: secretImportDocId
  }: TResyncSecretImportReplicationDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    // check if user has permission to import into destination  path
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

    const [secretImportDoc] = await secretImportDAL.find({
      folderId: folder.id,
      [`${TableName.SecretImport}.id` as "id"]: secretImportDocId
    });
    if (!secretImportDoc)
      throw new NotFoundError({ message: `Secret import with ID '${secretImportDocId}' not found` });

    if (!secretImportDoc.isReplication) throw new BadRequestError({ message: "Import is not in replication mode" });
    if (secretImportDoc.isPinned) {
      return secretImportVersionService.resyncImport({
        actor,
        projectId,
        permission,
        secretImport: secretImportDoc
      });
    }

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.SecretApproval)) {
      throw new BadRequestError({
        message: "Failed to create secret replication due to plan restriction. Upgrade plan to create replication."
      });
    }

    // check if user has permission to import from target path
    SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret, {
      environment: secretImportDoc.importEnv.slug,
      secretPath: secretImportDoc.importPath
    });

    await projectDAL.checkProjectUpgradeStatus(projectId);

    const sourceFolder = await folderDAL.findBySecretPath(
      projectId,
      secretImportDoc.importEnv.slug,
      secretImportDoc.importPath
    );

    if (permission.memberships.length && sourceFolder) {
      await keyStore.setItemWithExpiry(
        KeyStorePrefixes.SecretImportReplicationRunning(secretImportDoc.id),
        KeyStoreTtls.SecretImportReplicationRunningInSeconds,
        SECRET_IMPORT_REPLICATION_QUEUED
      );
      await secretQueueService.replicateSecrets({
        orgId: actor.org.id,
        secretPath: secretImportDoc.importPath,
        projectId,
        environmentSlug: secretImportDoc.importEnv.slug,
        environmentName: secretImportDoc.importEnv.name,
        pickOnlyImportIds: [secretImportDoc.id],
        actorId: actor.principal.id,
        actor: actor.principal.type
      });
    }

    return { message: "replication started" };
  };

  const getProjectImportCount = async ({
    path: secretPath,
    environment,
    projectId,
    actor,
    search
  }: TGetSecretImportsDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionActions.Read,
      subject: ProjectPermissionSub.SecretImports,
      fields: { environment, secretPath }
    });

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`
      });

    const allImports = await secretImportDAL.find({ folderId: folder.id, search, omitShadowedPinned: true });
    const accessible = await $annotateCrossProjectImports(allImports, projectId, actor.org.id);
    return accessible.length;
  };

  const getProjectImportMultiEnvCount = async ({
    path: secretPath,
    environments,
    projectId,
    actor,
    search
  }: Omit<TGetSecretImportsDTO, "environment"> & { environments: string[] }) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    const filteredEnvironments = [];
    for (const environment of environments) {
      if (
        permission.can({
          action: ProjectPermissionActions.Read,
          subject: ProjectPermissionSub.SecretImports,
          fields: { environment, secretPath }
        })
      ) {
        filteredEnvironments.push(environment);
      }
    }
    if (filteredEnvironments.length === 0) {
      return 0;
    }

    for (const environment of filteredEnvironments) {
      permission.assert({
        action: ProjectPermissionActions.Read,
        subject: ProjectPermissionSub.SecretImports,
        fields: { environment, secretPath }
      });
    }

    const folders = await folderDAL.findBySecretPathMultiEnv(projectId, environments, secretPath);
    if (!folders?.length)
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' not found on environments with slugs '${environments.join(", ")}'`
      });

    const importArrays = await Promise.all(
      folders.map(async (folder) => {
        const imports = await secretImportDAL.find({ folderId: folder.id, search });
        return $annotateCrossProjectImports(imports, projectId, actor.org.id);
      })
    );

    const seen = new Set<string>();
    for (const folderImports of importArrays) {
      for (const imp of folderImports) {
        seen.add(`${imp.importPath}:${imp.importEnv.id}`);
      }
    }
    return seen.size;
  };

  const getImports = async ({
    path: secretPath,
    environment,
    projectId,
    actor,
    search,
    limit,
    offset
  }: TGetSecretImportsDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionActions.Read,
      subject: ProjectPermissionSub.SecretImports,
      fields: { environment, secretPath }
    });

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' in environment with slug '${environment}' not found`
      });

    const secImports = await secretImportDAL.find({
      folderId: folder.id,
      search,
      limit,
      offset,
      omitShadowedPinned: true
    });
    return $annotateCrossProjectImports(secImports, projectId, actor.org.id);
  };

  const getImportById = async ({ actor, id: importId }: TGetSecretImportByIdDTO) => {
    const importDoc = await secretImportDAL.findById(importId);

    if (!importDoc) {
      throw new NotFoundError({ message: `Secret import with ID '${importId}' not found` });
    }

    // the folder to import into
    const folder = await folderDAL.findById(importDoc.folderId);

    if (!folder) throw new NotFoundError({ message: `Secret import folder with ID '${importDoc.folderId}' not found` });

    // the folder to import into, with path
    const [folderWithPath] = await folderDAL.findSecretPathByFolderIds(folder.projectId, [folder.id]);

    if (!folderWithPath) {
      throw new NotFoundError({
        message: `Folder with ID '${folder.id}' in project with ID ${folder.projectId} not found`
      });
    }

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: folder.projectId });

    permission.assert({
      action: ProjectPermissionActions.Read,
      subject: ProjectPermissionSub.SecretImports,
      fields: {
        environment: folder.environment.envSlug,
        secretPath: folderWithPath.path
      }
    });

    const importIntoEnv = await projectEnvDAL.findOne({
      projectId: folder.projectId,
      slug: folder.environment.envSlug
    });

    if (!importIntoEnv) {
      throw new NotFoundError({
        message: `Environment with slug '${folder.environment.envSlug}' in project with ID ${folder.projectId} not found`
      });
    }

    return {
      ...importDoc,
      projectId: folder.projectId,
      secretPath: folderWithPath.path,
      environment: {
        id: importIntoEnv.id,
        slug: importIntoEnv.slug,
        name: importIntoEnv.name
      }
    };
  };

  const getSecretsFromImports = async ({
    path: secretPath,
    environment,
    projectId,
    actor,
    secretReadSlot
  }: TGetSecretsFromImportDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionActions.Read,
      subject: ProjectPermissionSub.SecretImports,
      fields: { environment, secretPath }
    });
    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder) return [];
    // this will already order by position
    // so anything based on this order will also be in right position
    const secretImports = (
      await $annotateCrossProjectImports(
        await secretImportDAL.find({ folderId: folder.id, isReplication: false }),
        projectId,
        actor.org.id
      )
    ).filter((imp) => !imp.isAccessRevoked);
    const allowedImports = secretImports.filter((el) =>
      SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
        environment: el.importEnv.projectId && el.importEnv.projectId !== projectId ? environment : el.importEnv.slug,
        secretPath: el.importEnv.projectId && el.importEnv.projectId !== projectId ? secretPath : el.importPath
      })
    );

    const loadSecrets = async (reportSize: (secretCount: number) => void = () => {}) => {
      const importedSecrets = await fnSecretsFromImports({
        allowedImports,
        folderDAL,
        secretDAL,
        secretImportDAL,
        onSecretsLoaded: reportSize
      });
      reportSize(countImportedSecrets(importedSecrets));
      return importedSecrets;
    };

    return secretReadSlot
      ? secretReadSlot(loadSecrets, {
          sizeKey: getImportedSecretsSizeKey("imports", { projectId, environment, secretPath })
        })
      : loadSecrets();
  };

  const getRawSecretsFromImports = async ({
    path: secretPath,
    environment,
    projectId,
    actor,
    secretReadSlot
  }: TGetSecretsFromImportDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionActions.Read,
      subject: ProjectPermissionSub.SecretImports,
      fields: { environment, secretPath }
    });
    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder) return [];
    // this will already order by position
    // so anything based on this order will also be in right position
    const secretImports = (
      await $annotateCrossProjectImports(
        await secretImportDAL.find({ folderId: folder.id, isReplication: false }),
        projectId,
        actor.org.id
      )
    ).filter((imp) => !imp.isAccessRevoked);

    const { botKey, shouldUseSecretV2Bridge } = await projectBotService.getBotKey(projectId);
    const sizeKey = getImportedSecretsSizeKey("imports-raw", { projectId, environment, secretPath });
    if (shouldUseSecretV2Bridge) {
      const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
        type: KmsDataKey.SecretManager,
        projectId
      });
      const loadSecrets = async (reportSize: (secretCount: number) => void = () => {}) => {
        const importedSecrets = await fnSecretsV2FromImports({
          secretImports,
          folderDAL,
          viewSecretValue: true,
          secretDAL: secretV2BridgeDAL,
          secretImportDAL,
          secretImportVersionService,
          folderIds: [folder.id],
          decryptor: (value) => (value ? secretManagerDecryptor({ cipherTextBlob: value }).toString() : ""),
          importAccessScopeByFolderId: new Map([[folder.id, { environment, secretPath }]]),
          hasSecretAccess: (expandEnvironment, expandSecretPath, expandSecretKey, expandSecretTags) =>
            SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
              environment: expandEnvironment,
              secretPath: expandSecretPath,
              secretName: expandSecretKey,
              secretTags: expandSecretTags
            }),
          projectId,
          projectFolderGrantDAL,
          actorOrgId: actor.org.id,
          orgDAL,
          kmsDataKeyService,
          onSecretsLoaded: reportSize
        });
        reportSize(countImportedSecrets(importedSecrets));
        return importedSecrets;
      };

      return secretReadSlot ? secretReadSlot(loadSecrets, { sizeKey }) : loadSecrets();
    }

    if (!botKey)
      throw new NotFoundError({
        message: `Project bot not found for project with ID '${projectId}'. Please upgrade your project.`,
        name: "bot_not_found_error"
      });

    const allowedImports = secretImports.filter((el) =>
      SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
        environment: el.importEnv.slug,
        secretPath: el.importPath
      })
    );
    const loadLegacySecrets = async (reportSize: (secretCount: number) => void = () => {}) => {
      const importedSecrets = await fnSecretsFromImports({
        allowedImports,
        folderDAL,
        secretDAL,
        secretImportDAL,
        onSecretsLoaded: reportSize
      });
      reportSize(countImportedSecrets(importedSecrets));
      return importedSecrets.map((el) => ({
        ...el,
        secrets: el.secrets.map((encryptedSecret) =>
          decryptSecretRaw(
            { ...encryptedSecret, workspace: projectId, environment, secretPath, secretValueHidden: false },
            botKey
          )
        )
      }));
    };

    return secretReadSlot ? secretReadSlot(loadLegacySecrets, { sizeKey }) : loadLegacySecrets();
  };

  const getImportsMultiEnv = async ({
    path: secretPath,
    environments,
    projectId,
    actor,
    search,
    limit,
    offset,
    includeImportDetails = false
  }: Omit<TGetSecretImportsDTO, "environment"> & { environments: string[]; includeImportDetails?: boolean }) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    const filteredEnvironments = [];
    for (const environment of environments) {
      if (
        permission.can({
          action: ProjectPermissionActions.Read,
          subject: ProjectPermissionSub.SecretImports,
          fields: { environment, secretPath }
        })
      ) {
        filteredEnvironments.push(environment);
      }
    }
    if (filteredEnvironments.length === 0) {
      return [];
    }

    const folders = await folderDAL.findBySecretPathMultiEnv(projectId, filteredEnvironments, secretPath);
    if (!folders?.length)
      throw new NotFoundError({
        message: `Folder with path '${secretPath}' not found on environments with slugs '${environments.join(", ")}'`
      });

    const secImportsArrays = await Promise.all(
      folders.map(async (folder) => {
        const imports = await secretImportDAL.find({
          folderId: folder.id,
          search,
          limit,
          offset,
          omitShadowedPinned: true
        });
        const annotated = await $annotateCrossProjectImports(imports, projectId, actor.org.id);
        return annotated.map((importItem) => ({
          ...importItem,
          environment: folder.environment.slug
        }));
      })
    );
    const imports = secImportsArrays.flat();
    if (!includeImportDetails || !imports.length) return imports;

    const sourceFolders = await folderDAL.findByManySecretPath(
      imports.map((imp) => ({ envId: imp.importEnv.id, secretPath: imp.importPath }))
    );
    const { shouldUseSecretV2Bridge } = await projectBotService.getBotKey(projectId);
    const countableSourceFolderIds = imports.map((imp, idx) => {
      const sourceFolder = sourceFolders[idx];
      if (!shouldUseSecretV2Bridge || !sourceFolder || imp.isAccessRevoked) return undefined;
      const canDescribeDestination = SecretReadAccess.can(permission, ProjectPermissionSecretActions.DescribeSecret, {
        environment: imp.environment,
        secretPath
      });
      if (!canDescribeDestination) return undefined;
      const isCrossProject = Boolean(imp.importEnv.projectId) && imp.importEnv.projectId !== projectId;
      const canDescribeSource =
        isCrossProject ||
        SecretReadAccess.can(permission, ProjectPermissionSecretActions.DescribeSecret, {
          environment: imp.importEnv.slug,
          secretPath: imp.importPath
        });
      return canDescribeSource ? sourceFolder.id : undefined;
    });
    // Imported secrets also include the source folder's own imports, except across projects, which resolve one level.
    const sourceFolderIdsWithImports = new Set(
      await secretImportDAL.findFolderIdsWithImports(
        imports.flatMap((imp, idx) => {
          const sourceFolderId = countableSourceFolderIds[idx];
          return sourceFolderId && imp.importEnv.projectId === projectId ? [sourceFolderId] : [];
        })
      )
    );
    // TODO: remove once direct imports are converted to pinned imports. Until then a pinned import also returns the
    // secrets of imports in its chain that are not pinned, which its pins cannot count.
    const unpinnedImportsByPinnedSourceFolderId = await secretImportVersionService.findUnpinnedImportsInPinnedChains(
      unique(imports.flatMap((imp, idx) => (imp.isPinned ? (countableSourceFolderIds[idx] ?? []) : []))),
      projectId
    );
    // TODO: remove with the lookup above. A pinned import whose folder is under a change policy is not served those
    // secrets (see `addUnpinnedImportSecretsInPinnedChains`), so its pins count everything it returns.
    const heldImports = Object.keys(unpinnedImportsByPinnedSourceFolderId).length
      ? await secretImportVersionService.findImportsHeldByChangePolicy(
          imports.filter(({ isPinned }) => isPinned),
          { projectId, actor: ActorType.USER }
        )
      : new Map<string, unknown>();
    const hasNestedImports = imports.map((imp, idx) => {
      const sourceFolderId = countableSourceFolderIds[idx];
      if (!sourceFolderId) return false;
      if (imp.isPinned) {
        return !heldImports.has(imp.id) && Boolean(unpinnedImportsByPinnedSourceFolderId[sourceFolderId]?.length);
      }
      return imp.importEnv.projectId === projectId && sourceFolderIdsWithImports.has(sourceFolderId);
    });
    hasNestedImports.forEach((isNested, idx) => {
      if (isNested) countableSourceFolderIds[idx] = undefined;
    });
    const countPairs = imports.flatMap((imp, idx) => {
      const sourceFolderId = countableSourceFolderIds[idx];
      return sourceFolderId && !imp.isPinned ? [{ sourceFolderId, destinationFolderId: imp.folderId }] : [];
    });
    const [pinnedCounts, counts] = await Promise.all([
      secretImportVersionDAL.countPinnedKeysNotInDestination(
        imports.flatMap((imp, idx) => (imp.isPinned && countableSourceFolderIds[idx] ? [imp.id] : []))
      ),
      secretV2BridgeDAL.countKeysNotInFolder(countPairs)
    ]);
    const pinnedCountByImportId = new Map(pinnedCounts.map(({ secretImportId, count }) => [secretImportId, count]));
    const countByPair = new Map(
      counts.map(({ sourceFolderId, destinationFolderId, count }) => [
        `${sourceFolderId}:${destinationFolderId}`,
        count
      ])
    );
    const running = await Promise.all(
      imports.map((imp) =>
        imp.isReplication ? keyStore.getItem(KeyStorePrefixes.SecretImportReplicationRunning(imp.id)) : null
      )
    );

    return imports.map((imp, idx) => {
      const sourceFolderId = countableSourceFolderIds[idx];
      const importedSecretCount = imp.isPinned
        ? (pinnedCountByImportId.get(imp.id) ?? 0)
        : (countByPair.get(`${sourceFolderId}:${imp.folderId}`) ?? 0);
      return {
        ...imp,
        isSourceMissing: !sourceFolders[idx],
        isReplicationRunning: Boolean(imp.isReplication && running[idx]),
        hasNestedImports: hasNestedImports[idx],
        importedSecretCount: sourceFolderId ? importedSecretCount : undefined
      };
    });
  };

  const getFolderIsImportedBy = async ({
    path: secretPath,
    environment,
    projectId,
    actor,
    secrets
  }: TGetSecretImportsDTO & {
    secrets: { secretKey: string; secretValue: string; id: string }[] | undefined;
  }) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    if (
      permission.cannot({
        action: ProjectPermissionActions.Read,
        subject: ProjectPermissionSub.SecretImports,
        fields: { environment, secretPath }
      })
    ) {
      return [];
    }

    const folder = await folderDAL.findBySecretPath(projectId, environment, secretPath);
    if (!folder) return [];

    const project = await requestMemoize(requestMemoKeys.projectFindById(projectId), () =>
      projectDAL.findById(projectId)
    );
    const importedBy = await secretImportDAL.getFolderIsImportedBy(
      secretPath,
      folder.envId,
      environment,
      projectId,
      project.slug
    );

    const sameProjItems = importedBy.filter((el) => !el.projectSlug);
    let crossProjItems = importedBy.filter((el) => el.projectSlug);

    if (crossProjItems.length) {
      const importedByOrg = await orgDAL.findOrgById(actor.org.id);
      if (!(importedByOrg?.allowCrossProjectSecretSharing ?? false)) {
        crossProjItems = [];
      } else {
        const targetProjectIds = crossProjItems
          .map((el) => el.projectId)
          .filter((targetProjectId): targetProjectId is string => Boolean(targetProjectId));
        const grants = targetProjectIds.length
          ? await projectFolderGrantDAL.find({
              sourceFolderId: folder.id,
              $in: { targetProjectId: targetProjectIds }
            })
          : [];
        const grantedTargetProjectIds = new Set(grants.map((grant) => grant.targetProjectId));

        crossProjItems = crossProjItems.filter((el) => el.projectId && grantedTargetProjectIds.has(el.projectId));
      }
    }

    const deepPaths: { path: string; folderId: string }[] = [];

    await Promise.all([
      ...sameProjItems.map(async (el) => {
        const envDeepPaths = await recursivelyGetSecretPaths({
          folderDAL,
          projectEnvDAL,
          projectId,
          environment: el.envSlug,
          currentPath: "/"
        });
        deepPaths.push(...envDeepPaths);
      }),
      ...crossProjItems.map(async (el) => {
        const envDeepPaths = await recursivelyGetSecretPaths({
          folderDAL,
          projectEnvDAL,
          projectId: el.projectId!,
          environment: el.envSlug,
          currentPath: "/"
        });
        deepPaths.push(...envDeepPaths);
      })
    ]);

    const result = [
      ...sameProjItems.map((el) => ({
        environment: {
          name: el.envName,
          slug: el.envSlug
        },
        folders: el.folders.map((folderItem) => ({
          folderId: folderItem.folderId,
          isImported: folderItem.folderImported,
          secrets: folderItem.secrets,
          name: deepPaths.find((p) => p.folderId === folderItem.folderId)?.path || `...${folderItem.folderName}`
        }))
      })),
      ...crossProjItems.map((el) => ({
        environment: {
          name: el.envName,
          slug: el.envSlug
        },
        project: {
          name: el.projectName!,
          slug: el.projectSlug!,
          id: el.projectId!
        },
        folders: el.folders.map((folderItem) => ({
          folderId: folderItem.folderId,
          isImported: folderItem.folderImported,
          secrets: folderItem.secrets,
          name: deepPaths.find((p) => p.folderId === folderItem.folderId)?.path || `...${folderItem.folderName}`
        }))
      }))
    ];

    // Special case for same folder references as these do not have an entry on the references table
    const locallyReferenced =
      secrets
        ?.filter((secret) => {
          return secrets.some(
            (otherSecret) =>
              otherSecret.secretKey !== secret.secretKey && secret.secretValue.includes(`\${${otherSecret.secretKey}}`)
          );
        })
        .flatMap((secret) => {
          return secrets
            .filter(
              (otherSecret) =>
                otherSecret.secretKey !== secret.secretKey &&
                secret.secretValue.includes(`\${${otherSecret.secretKey}}`)
            )
            .map((otherSecret) => ({
              secretId: secret.secretKey,
              referencedSecretKey: otherSecret.secretKey,
              referencedSecretEnv: environment
            }));
        }) || [];
    if (locallyReferenced.length > 0) {
      const existingEnvIndex = result.findIndex(
        (item) => !("project" in item) && item.environment.slug === environment
      );

      if (existingEnvIndex >= 0) {
        const existingFolderIndex = result[existingEnvIndex].folders.findIndex(
          (folderItem) => folderItem.name === secretPath
        );

        if (existingFolderIndex >= 0) {
          if (!result[existingEnvIndex].folders[existingFolderIndex].secrets) {
            result[existingEnvIndex].folders[existingFolderIndex].secrets = [];
          }

          const existingSecrets = result[existingEnvIndex].folders[existingFolderIndex].secrets || [];
          locallyReferenced.forEach((ref) => {
            if (
              !existingSecrets.some(
                (s) => s.secretId === ref.secretId && s.referencedSecretKey === ref.referencedSecretKey
              )
            ) {
              existingSecrets.push(ref);
            }
          });
        } else {
          result[existingEnvIndex].folders.push({
            folderId: folder.id,
            isImported: false,
            secrets: locallyReferenced,
            name: secretPath
          });
        }
      } else {
        result.push({
          environment: {
            slug: environment,
            name: environment
          },
          folders: [
            {
              folderId: folder.id,
              isImported: false,
              secrets: locallyReferenced,
              name: secretPath
            }
          ]
        });
      }
    }

    return result;
  };

  return {
    createImport,
    updateImport,
    deleteImport,
    getImports,
    getImportById,
    getSecretsFromImports,
    getRawSecretsFromImports,
    resyncSecretImportReplication,
    getProjectImportCount,
    fnSecretsFromImports,
    getProjectImportMultiEnvCount,
    getImportsMultiEnv,
    getFolderIsImportedBy
  };
};
