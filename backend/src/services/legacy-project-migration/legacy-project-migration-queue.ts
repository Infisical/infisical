import { randomUUID } from "crypto";

import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";

import { TLegacyProjectMigrationDALFactory } from "./legacy-project-migration-dal";
import { TLegacyProjectMigrationServiceFactory } from "./legacy-project-migration-service";
import {
  LegacyProjectMigrationSweepPhase,
  TLegacyProjectMigrationSweepPayload
} from "./legacy-project-migration-types";

// Each step handles one batch and queues the next, so no job outlives a deploy by much and a run picks up where it
// left off after a restart. Projects run one at a time: each holds its folders locked while it writes.
const SWEEP_BATCH_SIZE = 50;
// Long enough to outlast any one step; each step refreshes it, so a run that dies frees the slot after this long.
const SWEEP_RUN_TTL_SECONDS = 60 * 60;

type TLegacyProjectMigrationQueueFactoryDep = {
  legacyProjectMigrationDAL: Pick<
    TLegacyProjectMigrationDALFactory,
    "findAutoMigrationCandidates" | "findMissingReadIndexes" | "buildReadIndexes"
  >;
  legacyProjectMigrationService: Pick<TLegacyProjectMigrationServiceFactory, "migrateProject">;
  queueService: Pick<TQueueServiceFactory, "queue" | "start">;
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiry" | "setItemWithExpiryNX" | "getItemPrimary" | "deleteItem">;
  cronJob: TCronJobFactory;
};

export type TLegacyProjectMigrationQueueFactory = ReturnType<typeof legacyProjectMigrationQueueFactory>;

export const legacyProjectMigrationQueueFactory = ({
  legacyProjectMigrationDAL,
  legacyProjectMigrationService,
  queueService,
  keyStore,
  cronJob
}: TLegacyProjectMigrationQueueFactoryDep) => {
  const $queueStep = async (payload: TLegacyProjectMigrationSweepPayload) => {
    await queueService.queue(QueueName.LegacyProjectMigration, QueueJobs.LegacyProjectMigrationSweep, payload, {
      jobId: `legacy-project-migration-${payload.runId}-${payload.phase}-${payload.afterId ?? "start"}`,
      removeOnComplete: true,
      removeOnFail: { age: 24 * 3600 },
      attempts: 3,
      backoff: { type: "exponential", delay: 30_000 }
    });
  };

  const startSweep = async () => {
    const runId = randomUUID();
    const started = await keyStore.setItemWithExpiryNX(
      KeyStorePrefixes.LegacyProjectMigrationSweepRun,
      SWEEP_RUN_TTL_SECONDS,
      runId
    );
    if (!started) {
      logger.info("LegacyProjectMigration: a sweep is already running, skipping this tick");
      return;
    }

    logger.info(`LegacyProjectMigration: sweep started [runId=${runId}]`);
    await $queueStep({
      runId,
      phase: LegacyProjectMigrationSweepPhase.NoSecrets,
      stats: { succeeded: 0, failed: 0 }
    });
  };

  const $runStep = async ({ runId, phase, afterId, stats }: TLegacyProjectMigrationSweepPayload) => {
    // From the primary: the step that queued this one just wrote the key there, and a read replica may not have it yet.
    const activeRunId = await keyStore.getItemPrimary(KeyStorePrefixes.LegacyProjectMigrationSweepRun);
    if (activeRunId !== runId) {
      logger.info(`LegacyProjectMigration: sweep superseded, stopping [runId=${runId}]`);
      return;
    }
    await keyStore.setItemWithExpiry(KeyStorePrefixes.LegacyProjectMigrationSweepRun, SWEEP_RUN_TTL_SECONDS, runId);

    if (phase === LegacyProjectMigrationSweepPhase.NoSecrets && !afterId) {
      const missingIndexes = await legacyProjectMigrationDAL.findMissingReadIndexes();
      if (missingIndexes.length) {
        logger.info(
          `LegacyProjectMigration: building indexes before the sweep [runId=${runId}] [indexes=${missingIndexes.join(",")}]`
        );
        await legacyProjectMigrationDAL.buildReadIndexes(missingIndexes);
        await keyStore.setItemWithExpiry(KeyStorePrefixes.LegacyProjectMigrationSweepRun, SWEEP_RUN_TTL_SECONDS, runId);
      }
    }

    const candidates = await legacyProjectMigrationDAL.findAutoMigrationCandidates({
      hasSecrets: phase === LegacyProjectMigrationSweepPhase.WithSecrets,
      afterId,
      limit: SWEEP_BATCH_SIZE
    });

    const nextStats = { ...stats };
    for (const candidate of candidates) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const result = await legacyProjectMigrationService.migrateProject({ projectId: candidate.id, dryRun: false });
        nextStats.succeeded += 1;
        logger.info(
          result,
          `LegacyProjectMigration: project upgraded [runId=${runId}] [projectId=${result.projectId}] [orgId=${result.orgId}] [fromVersion=${result.fromVersion}] [keySource=${result.keySource}] [secrets=${result.secrets}] [secretVersions=${result.secretVersions}] [addedCurrentVersions=${result.addedCurrentVersions}] [droppedSecretVersions=${result.droppedSecretVersions}]`
        );
      } catch (error) {
        nextStats.failed += 1;
        logger.error(
          error,
          `LegacyProjectMigration: upgrade failed [runId=${runId}] [projectId=${candidate.id}] [orgId=${candidate.orgId}] [fromVersion=${candidate.version}]`
        );
      }
    }

    if (candidates.length === SWEEP_BATCH_SIZE) {
      await $queueStep({ runId, phase, afterId: candidates[candidates.length - 1].id, stats: nextStats });
      return;
    }
    if (phase === LegacyProjectMigrationSweepPhase.NoSecrets) {
      await $queueStep({ runId, phase: LegacyProjectMigrationSweepPhase.WithSecrets, stats: nextStats });
      return;
    }

    await keyStore.deleteItem(KeyStorePrefixes.LegacyProjectMigrationSweepRun);
    logger.info(
      nextStats,
      `LegacyProjectMigration: sweep finished [runId=${runId}] [succeeded=${nextStats.succeeded}] [failed=${nextStats.failed}]`
    );
  };

  // Only real upgrades run on a schedule. A dry run decrypts every legacy project and changes nothing, so repeating it
  // would only load the database; run one by hand with `npm run migrate:legacy-projects -- --dry-run`.
  const init = () => {
    queueService.start(QueueName.LegacyProjectMigration, async (job) => $runStep(job.data), { concurrency: 1 });

    cronJob.register({
      name: CronJobName.LegacyProjectMigration,
      pattern: "0 */6 * * *",
      runHashTtlS: 6 * 60 * 60,
      enabled: getConfig().LEGACY_PROJECT_MIGRATION_ENABLED,
      handler: startSweep
    });
  };

  return { init, startSweep };
};
