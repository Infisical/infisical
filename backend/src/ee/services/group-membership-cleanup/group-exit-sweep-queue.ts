import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { groupBy } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { emitOrgMembershipRemoved, toOrgMembershipActors } from "@app/services/org/org-membership-events";

import { TGroupMembershipCleanupDALFactory, TOrphanedGroupExitActor } from "./group-membership-cleanup-dal";

export const GROUP_EXIT_SWEEP_LIMIT = 5000;
export const GROUP_EXIT_SWEEP_STATEMENT_TIMEOUT_MS = 3 * 60_000;

type TGroupExitSweepQueueDep = {
  cronJob: TCronJobFactory;
  groupMembershipCleanupDAL: Pick<TGroupMembershipCleanupDALFactory, "findOrphanedGroupExitActors">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "findOutOfScopeUserRecipients">;
  eventEmitter: TEventEmitter;
};

export type TGroupExitSweepQueueFactory = ReturnType<typeof groupExitSweepQueueFactory>;

// Backstop for the group exit consumers, for an event the outbox gave up on: finds actors holding privileges, live PAM
// sessions, Agent Vault values or alert recipient slots in an org's projects they reach in no way at all, and emits an
// org membership removal for each so the consumers run again. Narrower than the PAM and Agent Vault consumers, which
// also act on a member who still reaches the project but lost launch rights or a bundle with the group; those rows
// would need the permission engine per row. Legacy project keys are not swept: without a membership they grant nothing.
export const groupExitSweepQueueFactory = ({
  cronJob,
  groupMembershipCleanupDAL,
  alertChannelRecipientDAL,
  eventEmitter
}: TGroupExitSweepQueueDep) => {
  const runSweep = async () => {
    const projectOrphans = await groupMembershipCleanupDAL.findOrphanedGroupExitActors({
      limit: GROUP_EXIT_SWEEP_LIMIT,
      statementTimeoutMs: GROUP_EXIT_SWEEP_STATEMENT_TIMEOUT_MS
    });
    const alertOrphans = await alertChannelRecipientDAL.findOutOfScopeUserRecipients({
      limit: GROUP_EXIT_SWEEP_LIMIT,
      statementTimeoutMs: GROUP_EXIT_SWEEP_STATEMENT_TIMEOUT_MS
    });
    const orphans: TOrphanedGroupExitActor[] = [
      ...projectOrphans,
      ...alertOrphans.map(({ orgId, userId }) => ({ orgId, actorUserId: userId, actorIdentityId: null }))
    ];

    let actorCount = 0;
    for (const [orgId, rows] of Object.entries(groupBy(orphans, (row) => row.orgId))) {
      const userIds = [...new Set(rows.flatMap((row) => (row.actorUserId ? [row.actorUserId] : [])))];
      const identityIds = [...new Set(rows.flatMap((row) => (row.actorIdentityId ? [row.actorIdentityId] : [])))];
      actorCount += userIds.length + identityIds.length;
      // eslint-disable-next-line no-await-in-loop
      await emitOrgMembershipRemoved(eventEmitter, { orgId, actors: toOrgMembershipActors({ userIds, identityIds }) });
    }

    if (projectOrphans.length >= GROUP_EXIT_SWEEP_LIMIT || alertOrphans.length >= GROUP_EXIT_SWEEP_LIMIT) {
      logger.warn(
        `cron[group-exit-cleanup-sweep]: hit the ${GROUP_EXIT_SWEEP_LIMIT} row limit; the remainder waits for the next run`
      );
    }
    return { actors: actorCount };
  };

  const init = () => {
    const appCfg = getConfig();
    cronJob.register({
      name: CronJobName.GroupExitCleanupSweep,
      pattern: "15 5 * * *",
      runHashTtlS: 24 * 60 * 60,
      enabled: !appCfg.isSecondaryInstance,
      handler: async () => {
        const { actors } = await runSweep();
        logger.info(`cron[group-exit-cleanup-sweep]: queued ${actors} actors with leftovers from a group exit`);
      }
    });
  };

  return { init, runSweep };
};
