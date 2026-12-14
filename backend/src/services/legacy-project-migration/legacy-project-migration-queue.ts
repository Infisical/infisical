import { randomUUID } from "crypto";

import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";

import { TLegacyProjectMigrationDALFactory } from "./legacy-project-migration-dal";
import { TLegacyProjectMigrationServiceFactory } from "./legacy-project-migration-service";
import {
  LegacyProjectMigrationMode,
  LegacyProjectMigrationSweepPhase,
  TLegacyProjectMigrationSweepPayload
} from "./legacy-project-migration-types";

// Each step handles one batch and queues the next, so no job outlives a deploy by much and a run picks up where it
// left off after a restart. Projects run one at a time: each holds its folders locked while it writes.
const SWEEP_BATCH_SIZE = 50;
// Long enough to outlast any one step; each step refreshes it, so a run that dies frees the slot after this long.
const SWEEP_RUN_TTL_SECONDS = 60 * 60;

type TLegacyProjectMigrationQueueFactoryDep = {
  legacyProjectMigrationDAL: Pick<TLegacyProjectMigrationDALFactory, "findAutoMigrationCandidates">;
  legacyProjectMigrationService: Pick<TLegacyProjectMigrationServiceFactory, "migrateProject">;
  queueService: Pick<TQueueServiceFactory, "queue" | "start">;
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiry" | "setItemWithExpiryNX" | "getItem" | "deleteItem">;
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

  const startSweep = async (mode: LegacyProjectMigrationMode.DryRun | LegacyProjectMigrationMode.Migrate) => {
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

    logger.info(`LegacyProjectMigration: sweep started [runId=${runId}] [mode=${mode}]`);
    await $queueStep({
      runId,
      mode,
      phase: LegacyProjectMigrationSweepPhase.NoSecrets,
      stats: { succeeded: 0, failed: 0 }
    });
  };

  const $runStep = async ({ runId, mode, phase, afterId, stats }: TLegacyProjectMigrationSweepPayload) => {
    const activeRunId = await keyStore.getItem(KeyStorePrefixes.LegacyProjectMigrationSweepRun);
    if (activeRunId !== runId) {
      logger.info(`LegacyProjectMigration: sweep superseded, stopping [runId=${runId}]`);
      return;
    }
    await keyStore.setItemWithExpiry(KeyStorePrefixes.LegacyProjectMigrationSweepRun, SWEEP_RUN_TTL_SECONDS, runId);

    const dryRun = mode === LegacyProjectMigrationMode.DryRun;
    const candidates = await legacyProjectMigrationDAL.findAutoMigrationCandidates({
      hasSecrets: phase === LegacyProjectMigrationSweepPhase.WithSecrets,
      afterId,
      limit: SWEEP_BATCH_SIZE
    });

    const nextStats = { ...stats };
    for (const candidate of candidates) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const result = await legacyProjectMigrationService.migrateProject({ projectId: candidate.id, dryRun });
        nextStats.succeeded += 1;
        logger.info(
          result,
          `LegacyProjectMigration: ${dryRun ? "dry run passed" : "project upgraded"} [runId=${runId}] [projectId=${result.projectId}] [orgId=${result.orgId}] [fromVersion=${result.fromVersion}] [keySource=${result.keySource}] [secrets=${result.secrets}] [secretVersions=${result.secretVersions}] [droppedSecretVersions=${result.droppedSecretVersions}]`
        );
      } catch (error) {
        nextStats.failed += 1;
        logger.error(
          error,
          `LegacyProjectMigration: ${dryRun ? "dry run failed" : "upgrade failed"} [runId=${runId}] [projectId=${candidate.id}] [orgId=${candidate.orgId}] [fromVersion=${candidate.version}]`
        );
      }
    }

    if (candidates.length === SWEEP_BATCH_SIZE) {
      await $queueStep({ runId, mode, phase, afterId: candidates[candidates.length - 1].id, stats: nextStats });
      return;
    }
    if (phase === LegacyProjectMigrationSweepPhase.NoSecrets) {
      await $queueStep({ runId, mode, phase: LegacyProjectMigrationSweepPhase.WithSecrets, stats: nextStats });
      return;
    }

    await keyStore.deleteItem(KeyStorePrefixes.LegacyProjectMigrationSweepRun);
    logger.info(
      nextStats,
      `LegacyProjectMigration: sweep finished [runId=${runId}] [mode=${mode}] [succeeded=${nextStats.succeeded}] [failed=${nextStats.failed}]`
    );
  };

  const init = () => {
    const mode = getConfig().LEGACY_PROJECT_MIGRATION_MODE as LegacyProjectMigrationMode;

    queueService.start(QueueName.LegacyProjectMigration, async (job) => $runStep(job.data), { concurrency: 1 });

    cronJob.register({
      name: CronJobName.LegacyProjectMigration,
      pattern: "0 */6 * * *",
      runHashTtlS: 6 * 60 * 60,
      enabled: mode !== LegacyProjectMigrationMode.Off,
      handler: async () => {
        if (mode === LegacyProjectMigrationMode.Off) return;
        await startSweep(mode);
      }
    });
  };

  return { init, startSweep };
};
