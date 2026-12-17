import { EventModificationType } from "@app/domains/platform/events/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { SecretReadAccess, TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { ProjectEvents } from "@app/ee/services/project-events/project-events-types";
import { BadRequestError, ConflictError, NotFoundError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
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
  emitPinnedImportModified,
  findPinnedImportOrThrow,
  pinSourceVersions
} from "./secret-import-version-fns";
import {
  TCreatePinnedSecretImportDTO,
  TDeletePinnedSecretImportDTO,
  TUpdatePinnedSecretImportDTO
} from "./secret-import-version-types";

type TSecretImportVersionServiceFactoryDep = {
  secretImportDAL: Pick<
    TSecretImportDALFactory,
    | "transaction"
    | "findOne"
    | "findIncludingExpired"
    | "countByFolderId"
    | "findLastImportPosition"
    | "create"
    | "update"
    | "delete"
    | "updateAllPosition"
  >;
  secretImportVersionDAL: Pick<TSecretImportVersionDALFactory, "batchInsert" | "delete" | "findPinsByImportFolderId">;
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "findLatestSharedVersionsByFolderId">;
  folderDAL: Pick<TSecretFolderDALFactory, "findBySecretPath" | "lockFoldersForUpdate">;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "findBySlugs" | "findById">;
  projectDAL: Pick<TProjectDALFactory, "checkProjectUpgradeStatus">;
  secretsPermissionService: Pick<TSecretsPermissionService, "getSecretsPermission">;
  licenseService: Pick<TLicenseService, "getPlan">;
  eventEmitter: TEventEmitter;
  secretQueueService: Pick<TSecretQueueFactory, "syncSecrets">;
  secretV2BridgeDAL: Pick<TSecretV2BridgeDALFactory, "invalidateSecretCacheByProjectId">;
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
  secretV2BridgeDAL
}: TSecretImportVersionServiceFactoryDep) => {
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
    const secImport = await secretImportDAL.transaction(async (tx) => {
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
      await pinSourceVersions(
        { folderDAL, secretVersionV2BridgeDAL, secretImportVersionDAL, projectId, secretImportId: doc.id, source },
        tx
      );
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
      return doc;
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
        await secretImportVersionDAL.delete({ secretImportId: id }, tx);
        await pinSourceVersions(
          { folderDAL, secretVersionV2BridgeDAL, secretImportVersionDAL, projectId, secretImportId: id, source },
          tx
        );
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
          importPath: isSourceChanging ? sourcePath : undefined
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

  return { createImport, updateImport, deleteImport };
};
