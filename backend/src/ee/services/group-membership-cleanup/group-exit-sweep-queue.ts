import { TAlertRecipientService } from "@app/domains/platform/alerting/ce/module";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { chunkArray, groupBy } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { emitOrgMembershipRemoved, toOrgMembershipActors } from "@app/services/org/org-membership-events";

import { pruneAlertRecipientsInOrg, TAlertRecipientCleanupDeps } from "./group-exit-cleanup-consumers";
import { ACTORS_PER_CLEANUP_TX } from "./group-exit-consumer";
import { TGroupMembershipCleanupDALFactory } from "./group-membership-cleanup-dal";

export const GROUP_EXIT_SWEEP_LIMIT = 5000;
export const GROUP_EXIT_SWEEP_STATEMENT_TIMEOUT_MS = 3 * 60_000;

type TGroupExitSweepQueueDep = TAlertRecipientCleanupDeps & {
  cronJob: TCronJobFactory;
  groupMembershipCleanupDAL: Pick<TGroupMembershipCleanupDALFactory, "findOrphanedGroupExitActors">;
  alertRecipientService: Pick<TAlertRecipientService, "findOutOfScopeUserRecipients" | "within">;
  eventEmitter: TEventEmitter;
};

export type TGroupExitSweepQueueFactory = ReturnType<typeof groupExitSweepQueueFactory>;

// Backstop for the group exit consumers, for an event the outbox gave up on: finds actors holding privileges, live PAM
// sessions or Agent Vault values in an org's projects they reach in no way at all, and emits an org membership removal
// for each so the consumers run again. Narrower than the PAM and Agent Vault consumers, which also act on a member who
// still reaches the project but lost launch rights or a bundle with the group; those rows would need the permission
// engine per row. Legacy project keys are not swept: without a membership they grant nothing. Alert recipients who are
// out of scope are pruned here directly instead: being out of scope includes a deactivated or invited member, who was
// never removed, so an org membership removal would be false for them.
export const groupExitSweepQueueFactory = (deps: TGroupExitSweepQueueDep) => {
  const { cronJob, groupMembershipCleanupDAL, alertRecipientService, eventEmitter } = deps;

  // Returns how many users' recipient rows were rechecked and whether every batch went through; a failed batch is
  // logged and left for the next run.
  const pruneAlertOrphans = async (alertOrphans: { orgId: string; userId: string }[]) => {
    let checked = 0;
    let failed = false;
    for (const [orgId, rows] of Object.entries(groupBy(alertOrphans, (row) => row.orgId))) {
      for (const userIds of chunkArray([...new Set(rows.map((row) => row.userId))], ACTORS_PER_CLEANUP_TX)) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await pruneAlertRecipientsInOrg(deps, orgId, userIds);
          checked += userIds.length;
        } catch (error) {
          failed = true;
          logger.error(error, `cron[group-exit-cleanup-sweep]: alert recipient prune failed [orgId=${orgId}]`);
        }
      }
    }
    return { checked, failed };
  };

  const runSweep = async () => {
    const projectOrphans = await groupMembershipCleanupDAL.findOrphanedGroupExitActors({
      limit: GROUP_EXIT_SWEEP_LIMIT,
      statementTimeoutMs: GROUP_EXIT_SWEEP_STATEMENT_TIMEOUT_MS
    });
    const { recipients: alertOrphans, advance } = await alertRecipientService.findOutOfScopeUserRecipients({
      limit: GROUP_EXIT_SWEEP_LIMIT,
      budgetMs: GROUP_EXIT_SWEEP_STATEMENT_TIMEOUT_MS
    });

    let actorCount = 0;
    for (const [orgId, rows] of Object.entries(groupBy(projectOrphans, (row) => row.orgId))) {
      const userIds = [...new Set(rows.flatMap((row) => (row.actorUserId ? [row.actorUserId] : [])))];
      const identityIds = [...new Set(rows.flatMap((row) => (row.actorIdentityId ? [row.actorIdentityId] : [])))];
      actorCount += userIds.length + identityIds.length;
      // eslint-disable-next-line no-await-in-loop
      await emitOrgMembershipRemoved(eventEmitter, { orgId, actors: toOrgMembershipActors({ userIds, identityIds }) });
    }
    const { checked: alertRecipients, failed } = await pruneAlertOrphans(alertOrphans);
    // A failed batch keeps the sweep's position, so the next run finds those recipients again.
    if (!failed) await advance();

    if (projectOrphans.length >= GROUP_EXIT_SWEEP_LIMIT || alertOrphans.length >= GROUP_EXIT_SWEEP_LIMIT) {
      logger.warn(
        `cron[group-exit-cleanup-sweep]: hit the ${GROUP_EXIT_SWEEP_LIMIT} row limit; the remainder waits for the next run`
      );
    }
    return { actors: actorCount, alertRecipients };
  };

  const init = () => {
    const appCfg = getConfig();
    cronJob.register({
      name: CronJobName.GroupExitCleanupSweep,
      pattern: "15 5 * * *",
      runHashTtlS: 24 * 60 * 60,
      enabled: !appCfg.isSecondaryInstance,
      handler: async () => {
        const { actors, alertRecipients } = await runSweep();
        logger.info(
          `cron[group-exit-cleanup-sweep]: queued ${actors} actors with leftovers from a group exit, rechecked the alert recipients of ${alertRecipients} users`
        );
      }
    });
  };

  return { init, runSweep };
};
