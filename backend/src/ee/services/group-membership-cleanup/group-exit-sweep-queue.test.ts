import { FakeAlertRecipientService } from "@app/domains/platform/alerting/ce/testing/fake-alert-recipient-service";

import { ACTORS_PER_CLEANUP_TX, TOrgAccessLockDeps } from "./group-exit-consumer";
import { groupExitSweepQueueFactory } from "./group-exit-sweep-queue";
import { TOrphanedGroupExitActor } from "./group-membership-cleanup-dal";

vi.mock("@app/lib/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  initLogger: () => {}
}));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG_ID = uuid(1);
const OTHER_ORG_ID = uuid(2);

const arrange = ({ projectOrphans = [] as TOrphanedGroupExitActor[] } = {}) => {
  // executionPromise marks it a Knex transaction, which sealKnexTransaction requires.
  const tx = { raw: vi.fn().mockResolvedValue(undefined), executionPromise: Promise.resolve() };
  const lockOrgAccess = vi.fn().mockResolvedValue(undefined);
  const alertRecipientService = new FakeAlertRecipientService();
  const emitted: unknown[] = [];
  const sweep = groupExitSweepQueueFactory({
    cronJob: { register: () => {} } as never,
    groupMembershipCleanupDAL: { findOrphanedGroupExitActors: async () => projectOrphans },
    alertRecipientService,
    eventEmitter: {
      emit: async (batch: unknown) => {
        emitted.push(batch);
      }
    } as never,
    orgDAL: {
      primaryNode: () => ({ node: "primary" }),
      findById: async (id: string) => ({ id, rootOrgId: null }),
      transaction: async (cb: (trx: unknown) => Promise<unknown>) => cb(tx)
    } as unknown as TOrgAccessLockDeps["orgDAL"],
    membershipService: { within: () => ({ lockOrgAccess }) } as unknown as TOrgAccessLockDeps["membershipService"]
  });
  return { sweep, alertRecipientService, emitted, lockOrgAccess };
};

describe("groupExitSweepQueueFactory", () => {
  test("should prune out-of-scope alert recipients per org under the org-access locks, without emitting a removal", async () => {
    // Setup
    const { sweep, alertRecipientService, emitted, lockOrgAccess } = arrange();
    const manyUserIds = Array.from({ length: ACTORS_PER_CLEANUP_TX + 1 }, (_, index) => uuid(100 + index));
    alertRecipientService.outOfScopeUserRecipients = [
      ...manyUserIds.map((userId) => ({ orgId: ORG_ID, userId })),
      { orgId: OTHER_ORG_ID, userId: uuid(10) }
    ];

    // Action
    const result = await sweep.runSweep();

    // Assert
    expect(emitted).toEqual([]);
    expect(alertRecipientService.pruned.map(({ userIds }) => userIds)).toEqual([
      manyUserIds.slice(0, ACTORS_PER_CLEANUP_TX),
      manyUserIds.slice(ACTORS_PER_CLEANUP_TX),
      [uuid(10)]
    ]);
    expect(alertRecipientService.pruned.every(({ transaction }) => transaction !== null)).toBe(true);
    expect(lockOrgAccess).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ actors: 0, alertRecipients: ACTORS_PER_CLEANUP_TX + 2 });
    expect(alertRecipientService.sweepAdvances).toBe(1);
  });

  test("should count only the batches that went through, leaving a failed one for the next run", async () => {
    // Setup
    const { sweep, alertRecipientService } = arrange();
    alertRecipientService.outOfScopeUserRecipients = [
      { orgId: ORG_ID, userId: uuid(10) },
      { orgId: OTHER_ORG_ID, userId: uuid(11) }
    ];
    const prune = alertRecipientService.within.bind(alertRecipientService);
    let calls = 0;
    alertRecipientService.within = (tx) => {
      const view = prune(tx);
      calls += 1;
      return calls === 1 ? { ...view, pruneOutOfScope: async () => Promise.reject(new Error("lock timeout")) } : view;
    };

    // Action
    const result = await sweep.runSweep();

    // Assert
    expect(alertRecipientService.pruned.map(({ userIds }) => userIds)).toEqual([[uuid(11)]]);
    expect(result).toEqual({ actors: 0, alertRecipients: 1 });
    expect(alertRecipientService.sweepAdvances).toBe(0);
  });

  test("should still emit an org membership removal for actors with project leftovers", async () => {
    // Setup
    const { sweep, alertRecipientService, emitted } = arrange({
      projectOrphans: [{ orgId: ORG_ID, actorUserId: uuid(10), actorIdentityId: null }]
    });

    // Action
    const result = await sweep.runSweep();

    // Assert
    expect(emitted).toHaveLength(1);
    expect(alertRecipientService.pruned).toEqual([]);
    expect(result).toEqual({ actors: 1, alertRecipients: 0 });
  });
});
