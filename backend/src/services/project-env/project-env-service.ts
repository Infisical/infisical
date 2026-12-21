import { Knex } from "knex";

import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { ProjectPermissionActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { TSecretRotationV2DALFactory } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-dal";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { ResourceLimit, resourceLimitsForPlan, TResourceLimits } from "@app/lib/resource-limits";
import { TApprovalPolicySecretEnvironmentDALFactory } from "@app/services/approval-policy/approval-policy-dal";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";

import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretImportVersionServiceFactory } from "../secret-import-version/secret-import-version-service";
import { TSecretImportDALFactory } from "../secret-import/secret-import-dal";
import { TWebhookDALFactory } from "../webhook/webhook-dal";
import { TProjectEnvDALFactory } from "./project-env-dal";
import { SOFT_DELETE_GRACE_MS } from "./project-env-queue";
import {
  TCreateEnvDTO,
  TDeleteEnvDTO,
  TGetEnvBySlugDTO,
  TGetEnvDTO,
  TRestoreEnvDTO,
  TUpdateEnvDTO
} from "./project-env-types";

type TProjectEnvServiceFactoryDep = {
  projectEnvDAL: TProjectEnvDALFactory;
  webhookDAL: Pick<TWebhookDALFactory, "countByEnvId" | "countByProjectId">;
  secretRotationV2DAL: Pick<TSecretRotationV2DALFactory, "countByEnvId" | "countByProject">;
  secretImportDAL: Pick<TSecretImportDALFactory, "findFolderPastLimitOnSourceRestore">;
  folderDAL: Pick<TSecretFolderDALFactory, "create">;
  secretsPermissionService: TSecretsPermissionService;
  licenseService: TLicenseService;
  keyStore: Pick<TKeyStoreFactory, "acquireLock" | "setItemWithExpiry" | "getItem" | "waitTillReady" | "deleteItem">;
  approvalPolicySecretEnvironmentDAL: Pick<TApprovalPolicySecretEnvironmentDALFactory, "findPolicyByEnvId">;
  secretImportVersionService: Pick<
    TSecretImportVersionServiceFactory,
    "softDeletePinsOfEnvironment" | "restorePinsOfEnvironment" | "releasePinsOfDeletedEnvironment"
  >;
};

export type TProjectEnvServiceFactory = ReturnType<typeof projectEnvServiceFactory>;

export const projectEnvServiceFactory = ({
  projectEnvDAL,
  webhookDAL,
  secretRotationV2DAL,
  secretImportDAL,
  secretsPermissionService,
  licenseService,
  keyStore,
  folderDAL,
  approvalPolicySecretEnvironmentDAL,
  secretImportVersionService
}: TProjectEnvServiceFactoryDep) => {
  const createEnvironment = async ({ projectId, actor, position, name, slug }: TCreateEnvDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionActions.Create, subject: ProjectPermissionSub.Environments });

    const lock = await keyStore
      .acquireLock([KeyStorePrefixes.ProjectEnvironmentLock(projectId)], 5000)
      .catch(() => null);

    try {
      if (!lock) {
        await keyStore.waitTillReady({
          key: KeyStorePrefixes.WaitUntilReadyProjectEnvironmentOperation(projectId),
          keyCheckCb: (val) => val === "true",
          waitingCb: () => logger.debug("Create project environment. Waiting for "),
          delay: 500
        });
      }

      const slugHolder = await projectEnvDAL.findBySlugIncludingExpired(projectId, slug);
      if (slugHolder) {
        if (slugHolder.deleteAfter) {
          throw new BadRequestError({
            message: `Environment slug '${slug}' is held by a pending-deletion environment. Permanently delete that environment first, then retry.`,
            name: "CreateEnvironment"
          });
        }
        throw new BadRequestError({
          message: "Environment with slug already exists",
          name: "CreateEnvironment"
        });
      }

      // getProjectPermission above guarantees project existence and org membership,
      // so actor.org.id === project.orgId, so no separate project lookup is needed.
      const plan = await licenseService.getPlan(actor.org.id);
      const env = await projectEnvDAL.transaction(async (tx) => {
        // Counted on the primary: the lock serializes creates, but a replica can still miss the one that just committed.
        const envs = await projectEnvDAL.find({ projectId }, { tx });
        if (plan.exceeds(PlanLimit.Environments, envs.length)) {
          throw new BadRequestError({
            message:
              "Failed to create environment due to environment limit reached. Upgrade plan to create more environments."
          });
        }

        if (position !== undefined) {
          // Check if there's an environment at the specified position
          const existingEnvWithPosition = await projectEnvDAL.findOne({ projectId, position }, tx);

          // If there is, then shift positions
          if (existingEnvWithPosition) {
            await projectEnvDAL.shiftPositions(projectId, position, tx);
          }

          const doc = await projectEnvDAL.create({ slug, name, projectId, position }, tx);
          await folderDAL.create({ name: "root", parentId: null, envId: doc.id, version: 1 }, tx);

          return doc;
        }
        // If no position is specified, add to the end
        const lastPos = await projectEnvDAL.findLastEnvPosition(projectId, tx);
        const doc = await projectEnvDAL.create({ slug, name, projectId, position: lastPos + 1 }, tx);
        await folderDAL.create({ name: "root", parentId: null, envId: doc.id, version: 1 }, tx);

        return doc;
      });

      await keyStore.setItemWithExpiry(
        KeyStorePrefixes.WaitUntilReadyProjectEnvironmentOperation(projectId),
        KeyStoreTtls.ProjectEnvironmentOperationMarkerInSeconds,
        "true"
      );

      return env;
    } finally {
      await lock?.release();
    }
  };

  const updateEnvironment = async ({ projectId, slug, actor, name, id, position }: TUpdateEnvDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.Environments });

    const lock = await keyStore
      .acquireLock([KeyStorePrefixes.ProjectEnvironmentLock(projectId)], 5000)
      .catch(() => null);

    try {
      if (!lock) {
        await keyStore.waitTillReady({
          key: KeyStorePrefixes.WaitUntilReadyProjectEnvironmentOperation(projectId),
          keyCheckCb: (val) => val === "true",
          waitingCb: () => logger.debug("Update project environment. Waiting for project environment update"),
          delay: 500
        });
      }

      const oldEnv = await projectEnvDAL.findOne({ id, projectId });
      if (!oldEnv) {
        throw new NotFoundError({
          message: `Environment with id '${id}' in project with ID '${projectId}' not found`
        });
      }
      if (slug) {
        const slugHolder = await projectEnvDAL.findBySlugIncludingExpired(projectId, slug);
        if (slugHolder && slugHolder.id !== id) {
          if (slugHolder.deleteAfter) {
            throw new BadRequestError({
              message: `Environment slug '${slug}' is held by a pending-deletion environment. Permanently delete that environment first, then retry.`,
              name: "UpdateEnvironment"
            });
          }
          throw new BadRequestError({
            message: "Environment with slug already exists",
            name: "UpdateEnvironment"
          });
        }
      }

      const envs = await projectEnvDAL.find({ projectId });
      // getProjectPermission above guarantees project existence and org membership,
      // so actor.org.id === project.orgId, so no separate project lookup is needed.
      const plan = await licenseService.getPlan(actor.org.id);
      // An update adds nothing, so it's refused only once the project is already over the limit.
      if (plan.exceeds(PlanLimit.Environments, envs.length, 0)) {
        throw new BadRequestError({
          message:
            "Failed to update environment due to environment limit exceeded. To update an environment, please upgrade your plan or remove unused environments."
        });
      }

      const env = await projectEnvDAL.transaction(async (tx) => {
        if (position) {
          const existingEnvWithPosition = await projectEnvDAL.findOne({ projectId, position }, tx);

          if (existingEnvWithPosition && existingEnvWithPosition.id !== oldEnv.id) {
            await projectEnvDAL.updateAllPosition(projectId, oldEnv.position, position, tx);
          }
        }
        const updated = await projectEnvDAL.updateById(oldEnv.id, { name, slug, position }, tx);
        await secretsPermissionService
          .within(sealKnexTransaction(tx))
          .invalidateFolderGrants({ projectIds: [projectId] });
        return updated;
      });

      await keyStore.setItemWithExpiry(
        KeyStorePrefixes.WaitUntilReadyProjectEnvironmentOperation(projectId),
        KeyStoreTtls.ProjectEnvironmentOperationMarkerInSeconds,
        "true"
      );

      return { environment: env, old: oldEnv };
    } finally {
      await lock?.release();
    }
  };

  const deleteEnvironment = async ({ projectId, actor, id, hardDelete = false }: TDeleteEnvDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionActions.Delete, subject: ProjectPermissionSub.Environments });

    const lock = await keyStore
      .acquireLock([KeyStorePrefixes.ProjectEnvironmentLock(projectId)], 5000)
      .catch(() => null);

    try {
      if (!lock) {
        await keyStore.waitTillReady({
          key: KeyStorePrefixes.WaitUntilReadyProjectEnvironmentOperation(projectId),
          keyCheckCb: (val) => val === "true",
          waitingCb: () => logger.debug("Delete project environment. Waiting for "),
          delay: 500
        });
      }

      const env = await projectEnvDAL.transaction(async (tx) => {
        const approvalPolicy = await approvalPolicySecretEnvironmentDAL.findPolicyByEnvId(id, tx);
        if (approvalPolicy) {
          throw new BadRequestError({
            message: `Environment is in use by ${approvalPolicy.policyType === ApprovalPolicyType.SecretAccess ? "a secret access approval policy" : "an approval policy"}`,
            name: "DeleteEnvironment"
          });
        }
        if (hardDelete) {
          await secretImportVersionService.releasePinsOfDeletedEnvironment(
            {
              projectId,
              orgId: actor.org.id,
              envId: id,
              actor: actor.principal.type,
              actorId: actor.principal.id,
              closedByUserId: actor.principal.type === ActorType.USER ? actor.principal.id : null
            },
            tx
          );
          const [doc] = await projectEnvDAL.delete({ id, projectId }, tx);
          if (!doc)
            throw new NotFoundError({
              message: `Environment with id '${id}' in project with ID '${projectId}' not found`,
              name: "DeleteEnvironment"
            });

          await projectEnvDAL.closePositionGap(projectId, doc.position, tx);
          await secretsPermissionService
            .within(sealKnexTransaction(tx))
            .invalidateFolderGrants({ projectIds: [projectId] });

          return doc;
        }

        const target = await projectEnvDAL.findOne({ id, projectId }, tx);
        if (!target)
          throw new NotFoundError({
            message: `Environment with id '${id}' in project with ID '${projectId}' not found`,
            name: "DeleteEnvironment"
          });

        await secretImportVersionService.softDeletePinsOfEnvironment(
          {
            projectId,
            orgId: actor.org.id,
            envId: id,
            actor: actor.principal.type,
            actorId: actor.principal.id
          },
          tx
        );

        const maxPos = await projectEnvDAL.findLastEnvPosition(projectId, tx);
        // Shift active rows first (closes the gap at oldPos), then place the
        // soft-deleted row at the pre-shift max active position. That slot is
        // now free since its previous active occupant was shifted down.
        await projectEnvDAL.closePositionGap(projectId, target.position, tx);

        const softDeletedAt = new Date();
        const deleteAfter = new Date(softDeletedAt.getTime() + SOFT_DELETE_GRACE_MS);
        const deletedByUserId = actor.principal.type === ActorType.USER ? actor.principal.id : null;
        const deletedByIdentityId = actor.principal.type === ActorType.IDENTITY ? actor.principal.id : null;
        const doc = await projectEnvDAL.softDeleteById(
          id,
          projectId,
          deleteAfter,
          softDeletedAt,
          deletedByUserId,
          deletedByIdentityId,
          maxPos,
          tx
        );
        if (!doc)
          throw new NotFoundError({
            message: `Environment with id '${id}' in project with ID '${projectId}' not found`,
            name: "DeleteEnvironment"
          });

        await secretsPermissionService
          .within(sealKnexTransaction(tx))
          .invalidateFolderGrants({ projectIds: [projectId] });
        return doc;
      });

      await keyStore.setItemWithExpiry(
        KeyStorePrefixes.WaitUntilReadyProjectEnvironmentOperation(projectId),
        KeyStoreTtls.ProjectEnvironmentOperationMarkerInSeconds,
        "true"
      );

      return env;
    } finally {
      await lock?.release();
    }
  };

  const $assertRestoreWithinLimits = async (
    {
      resourceLimits,
      projectId,
      envId,
      envSlug
    }: { resourceLimits: TResourceLimits; projectId: string; envId: string; envSlug: string },
    tx: Knex
  ) => {
    if (resourceLimits.max(ResourceLimit.WebhooksPerProject) !== null) {
      const restoring = await webhookDAL.countByEnvId(envId, tx);
      if (restoring) {
        resourceLimits.assertWithin({
          limit: ResourceLimit.WebhooksPerProject,
          used: await webhookDAL.countByProjectId(projectId, tx),
          adding: restoring,
          describe: (max) =>
            `Restoring environment '${envSlug}' would bring its ${restoring} webhooks back and the project past the maximum of ${max} webhooks. Delete webhooks you no longer use before restoring it.`
        });
      }
    }
    if (resourceLimits.max(ResourceLimit.SecretRotationsPerProject) !== null) {
      const restoring = await secretRotationV2DAL.countByEnvId(envId, tx);
      if (restoring) {
        resourceLimits.assertWithin({
          limit: ResourceLimit.SecretRotationsPerProject,
          used: await secretRotationV2DAL.countByProject(projectId, tx),
          adding: restoring,
          describe: (max) =>
            `Restoring environment '${envSlug}' would bring its ${restoring} secret rotations back and the project past the maximum of ${max} secret rotations. Delete rotations you no longer use before restoring it.`
        });
      }
    }
    const maxImports = resourceLimits.max(ResourceLimit.ImportsPerFolder);
    if (maxImports !== null) {
      const pastLimit = await secretImportDAL.findFolderPastLimitOnSourceRestore(envId, maxImports, tx);
      if (pastLimit) {
        throw new BadRequestError({
          name: "ResourceLimitExceeded",
          message: `Restoring environment '${envSlug}' would bring back imports that read from it and take a folder to ${pastLimit.total} secret imports, past the maximum of ${maxImports}. Remove imports from folders that import '${envSlug}' before restoring it.`
        });
      }
    }
  };

  const restoreEnvironment = async ({ projectId, actor, id }: TRestoreEnvDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionActions.Delete, subject: ProjectPermissionSub.Environments });

    const operationMarkerKey = KeyStorePrefixes.WaitUntilReadyProjectEnvironmentOperation(projectId);
    const lock = await keyStore
      .acquireLock([KeyStorePrefixes.ProjectEnvironmentLock(projectId)], 5000)
      .catch(() => null);

    try {
      if (!lock) {
        await keyStore.waitTillReady({
          key: operationMarkerKey,
          keyCheckCb: (val) => !val || val === "false",
          waitingCb: () =>
            logger.debug("Restore project environment. Waiting for previous environment operation to finish"),
          delay: 500
        });
      }

      await keyStore.setItemWithExpiry(
        operationMarkerKey,
        KeyStoreTtls.ProjectEnvironmentOperationMarkerInSeconds,
        "true"
      );

      const plan = await licenseService.getPlan(actor.org.id);
      const resourceLimits = resourceLimitsForPlan(plan);

      const env = await projectEnvDAL.transaction(async (tx) => {
        const target = await projectEnvDAL.findByIdIncludingExpired(id, tx);
        if (!target || target.projectId !== projectId || !target.deleteAfter) {
          throw new NotFoundError({
            message: `Soft-deleted environment with id '${id}' in project with ID '${projectId}' not found`,
            name: "RestoreEnvironment"
          });
        }

        if (new Date(target.deleteAfter).getTime() <= Date.now()) {
          throw new BadRequestError({
            message: "Cannot restore environment: its deletion grace period has already elapsed.",
            name: "RestoreEnvironment"
          });
        }

        const slugConflict = await projectEnvDAL.findOne({ projectId, slug: target.slug }, tx);
        if (slugConflict) {
          throw new BadRequestError({
            message: `Cannot restore environment: slug '${target.slug}' is already in use by another environment in this project. Rename or remove the conflicting environment, then retry.`,
            name: "RestoreEnvironment"
          });
        }

        const activeEnvs = await projectEnvDAL.find({ projectId }, { tx });
        if (plan.exceeds(PlanLimit.Environments, activeEnvs.length)) {
          throw new BadRequestError({
            message:
              "Failed to restore environment due to environment limit reached. Upgrade plan or remove an existing environment."
          });
        }
        await $assertRestoreWithinLimits({ resourceLimits, projectId, envId: id, envSlug: target.slug }, tx);
        await secretImportVersionService.restorePinsOfEnvironment(
          {
            projectId,
            orgId: actor.org.id,
            environment: { id, slug: target.slug, name: target.name },
            actor: actor.principal.type,
            actorId: actor.principal.id
          },
          tx
        );
        const lastPos = await projectEnvDAL.findLastEnvPosition(projectId, tx);
        const doc = await projectEnvDAL.restoreById(id, projectId, lastPos + 1, tx);
        if (!doc)
          throw new NotFoundError({
            message: `Soft-deleted environment with id '${id}' in project with ID '${projectId}' not found`,
            name: "RestoreEnvironment"
          });

        await secretsPermissionService
          .within(sealKnexTransaction(tx))
          .invalidateFolderGrants({ projectIds: [projectId] });
        return doc;
      });

      return env;
    } finally {
      await keyStore.deleteItem(operationMarkerKey);
      await lock?.release();
    }
  };

  const getEnvironmentById = async ({ actor, id }: TGetEnvDTO) => {
    const environment = await projectEnvDAL.findById(id);

    if (!environment) {
      throw new NotFoundError({
        message: `Environment with ID '${id}' not found`
      });
    }

    const { permission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: environment.projectId
    });

    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.Environments });

    return environment;
  };

  const getEnvironmentBySlug = async ({ actor, projectId, slug }: TGetEnvBySlugDTO) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.Environments });

    const environment = await projectEnvDAL.findOne({ projectId, slug });

    if (!environment) {
      throw new NotFoundError({
        message: `Environment with slug '${slug}' in project with ID '${projectId}' not found`
      });
    }

    return environment;
  };

  return {
    createEnvironment,
    updateEnvironment,
    deleteEnvironment,
    restoreEnvironment,
    getEnvironmentById,
    getEnvironmentBySlug
  };
};
