import { ProjectEvents } from "@app/ee/services/project-events/project-events-types";
import { MAX_REPLICATION_DEPTH } from "@app/ee/services/secret-replication/secret-replication-constants";
import { logger } from "@app/lib/logger";
import { QueueName, TQueueServiceFactory } from "@app/queue";

import { TProjectEnvDALFactory } from "../project-env/project-env-dal";
import { TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretImportDALFactory } from "../secret-import/secret-import-dal";
import { TSecretV2BridgeDALFactory } from "../secret-v2-bridge/secret-v2-bridge-dal";
import { TSecretVersionV2DALFactory } from "../secret-v2-bridge/secret-version-dal";
import { TSecretQueueFactory } from "../secret/secret-queue";
import { TSecretImportVersionDALFactory } from "./secret-import-version-dal";
import { reconcileImportPins } from "./secret-import-version-fns";
import { TSecretImportVersionServiceFactory } from "./secret-import-version-service";

type TSecretImportVersionQueueFactoryDep = {
  queueService: Pick<TQueueServiceFactory, "start" | "listen">;
  folderDAL: Pick<
    TSecretFolderDALFactory,
    "findBySecretPath" | "findSecretPathByFolderIds" | "lockFoldersForNoKeyUpdate"
  >;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "findBySlugs">;
  secretImportDAL: Pick<TSecretImportDALFactory, "find" | "findOne" | "updateById" | "transaction">;
  secretImportVersionDAL: Pick<
    TSecretImportVersionDALFactory,
    "findPinsByImportFolderId" | "upsertNewerPins" | "find" | "delete"
  >;
  secretVersionV2BridgeDAL: Pick<TSecretVersionV2DALFactory, "findLatestSharedVersionsByFolderId">;
  secretImportVersionService: Pick<
    TSecretImportVersionServiceFactory,
    "findImportsHeldByChangePolicy" | "holdImportPinsForApproval"
  >;
  secretQueueService: Pick<TSecretQueueFactory, "syncSecrets">;
  secretV2BridgeDAL: Pick<TSecretV2BridgeDALFactory, "invalidateSecretCacheByProjectId">;
};

export type TSecretImportVersionQueueFactory = ReturnType<typeof secretImportVersionQueueFactory>;

export const PIN_RECONCILE_FAILED_STATUS =
  "Failed to update the secret versions this import pins. It is retried automatically and on the next change to the source.";

enum PinReconcileOutcome {
  Changed = "changed",
  Unchanged = "unchanged",
  Skipped = "skipped"
}

export const secretImportVersionQueueFactory = ({
  queueService,
  folderDAL,
  projectEnvDAL,
  secretImportDAL,
  secretImportVersionDAL,
  secretVersionV2BridgeDAL,
  secretImportVersionService,
  secretQueueService,
  secretV2BridgeDAL
}: TSecretImportVersionQueueFactoryDep) => {
  queueService.start(QueueName.SecretImportPinReconcile, async (job) => {
    const {
      secretPath,
      environmentSlug,
      projectId,
      orgId,
      actorId,
      actor,
      _deDupeReplicationQueue: deDupeReplicationQueue,
      _deDupeQueue: deDupeQueue,
      _depth: depth = 0
    } = job.data;
    if (depth > MAX_REPLICATION_DEPTH) return;

    const sourceFolder = await folderDAL.findBySecretPath(projectId, environmentSlug, secretPath);
    const sourceEnvId = sourceFolder?.envId ?? (await projectEnvDAL.findBySlugs(projectId, [environmentSlug]))[0]?.id;
    if (!sourceEnvId) return;

    const sourcePath = sourceFolder?.path ?? secretPath;
    const pinnedImports = await secretImportDAL.find({
      importPath: sourcePath,
      importEnv: sourceEnvId,
      isPinned: true
    });
    if (!pinnedImports.length) return;

    const isRerun = job.attemptsStarted > 1;

    const reconcileDestination = async (secretImport: (typeof pinnedImports)[number]) => {
      const [destinationFolder] = await folderDAL.findSecretPathByFolderIds(projectId, [secretImport.folderId]);
      if (!destinationFolder) return PinReconcileOutcome.Skipped;

      const heldImports = await secretImportVersionService.findImportsHeldByChangePolicy([secretImport], {
        projectId,
        actor
      });
      const heldImport = heldImports.get(secretImport.id);
      if (heldImport) {
        await secretImportDAL.transaction((tx) =>
          secretImportVersionService.holdImportPinsForApproval(
            { ...heldImport.holdDto, projectId, actor, actorId, actorOrgId: orgId },
            tx
          )
        );
        return PinReconcileOutcome.Skipped;
      }

      const pinChanges = await secretImportDAL.transaction(async (tx) => {
        // The lock is on the destination folder, not on secret_versions_v2, because it guards the import's set of
        // pins rather than the versions. Repointing or deleting a pinned import takes this same lock, so the check
        // below sees the import's final source. It also runs reconciles of one import one at a time, which removing
        // a pin needs: a delete has no version to compare, so a slower job could otherwise re-insert a pin another
        // job just removed. Locking version rows would cover neither case, since a secret write inserts a new
        // version row instead of touching existing ones, and an emptied source folder has no rows to lock.
        await folderDAL.lockFoldersForNoKeyUpdate([destinationFolder.id], tx);
        const current = await secretImportDAL.findOne({ id: secretImport.id, folderId: destinationFolder.id }, tx);
        if (!current?.isPinned || current.importEnv !== sourceEnvId || current.importPath !== sourcePath) {
          return null;
        }
        const currentSourceFolder = await folderDAL.findBySecretPath(projectId, environmentSlug, secretPath, tx);
        if (currentSourceFolder?.id !== sourceFolder?.id) return null;
        if (!sourceFolder) {
          const removedPins = await secretImportVersionDAL.delete({ secretImportId: current.id }, tx);
          return { upsertedCount: 0, deletedCount: removedPins.length };
        }
        return reconcileImportPins(
          {
            secretVersionV2BridgeDAL,
            secretImportVersionDAL,
            secretImportId: current.id,
            sourceFolderId: sourceFolder.id
          },
          tx
        );
      });
      if (pinChanges === null) return PinReconcileOutcome.Skipped;

      const hasChanged = pinChanges.upsertedCount + pinChanges.deletedCount > 0;
      if (hasChanged) {
        logger.info(
          `Reconciled secret import pins [jobId=${job.id}] [importId=${secretImport.id}] [projectId=${projectId}] [upsertedCount=${pinChanges.upsertedCount}] [deletedCount=${pinChanges.deletedCount}]`
        );
      }
      if (hasChanged || isRerun) {
        await secretQueueService.syncSecrets({
          projectId,
          orgId,
          secretPath: destinationFolder.path,
          environmentSlug: destinationFolder.environmentSlug,
          environmentName: destinationFolder.environmentName,
          actorId,
          actor,
          _depth: depth + 1,
          _deDupeReplicationQueue: deDupeReplicationQueue,
          _deDupeQueue: deDupeQueue,
          events: [
            {
              type: ProjectEvents.SecretImportMutation,
              projectId,
              secretPath: destinationFolder.path,
              environment: destinationFolder.environmentSlug
            }
          ]
        });
      }
      if (hasChanged || secretImport.isReplicationSuccess === false) {
        await secretImportDAL.updateById(secretImport.id, {
          lastReplicated: new Date(),
          replicationStatus: null,
          isReplicationSuccess: true
        });
      }
      return hasChanged ? PinReconcileOutcome.Changed : PinReconcileOutcome.Unchanged;
    };

    let hasChanges = false;
    const failedImportIds: string[] = [];
    /* eslint-disable no-await-in-loop */
    for (const secretImport of pinnedImports) {
      try {
        const outcome = await reconcileDestination(secretImport);
        logger.info(
          `Reconciled secret import pins [jobId=${job.id}] [importId=${secretImport.id}] [projectId=${projectId}] [environment=${environmentSlug}] [secretPath=${secretPath}] [outcome=${outcome}]`
        );
        if (outcome === PinReconcileOutcome.Changed) hasChanges = true;
      } catch (error) {
        failedImportIds.push(secretImport.id);
        logger.error(
          error,
          `Failed to reconcile secret import pins [jobId=${job.id}] [importId=${secretImport.id}] [projectId=${projectId}] [environment=${environmentSlug}] [secretPath=${secretPath}]`
        );
        await secretImportDAL
          .updateById(secretImport.id, {
            lastReplicated: new Date(),
            replicationStatus: PIN_RECONCILE_FAILED_STATUS,
            isReplicationSuccess: false
          })
          .catch((statusError) =>
            logger.error(
              statusError,
              `Failed to record the pin reconcile failure [jobId=${job.id}] [importId=${secretImport.id}]`
            )
          );
      }
    }
    /* eslint-enable no-await-in-loop */

    if (hasChanges || isRerun) await secretV2BridgeDAL.invalidateSecretCacheByProjectId(projectId);

    if (failedImportIds.length) {
      throw new Error(
        `Failed to reconcile the pins of ${failedImportIds.length} secret import(s) reading [projectId=${projectId}] [environment=${environmentSlug}] [secretPath=${secretPath}]`
      );
    }
  });

  queueService.listen(QueueName.SecretImportPinReconcile, "failed", (job, err) => {
    logger.error(err, "Failed to reconcile secret import pins %s", job?.id);
  });
};
