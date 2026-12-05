import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { logger } from "@app/lib/logger";

import { TUserStores } from "../dependencies";

// Long enough that an invitation or sign-in which created an account and is still adding its membership, or a person
// halfway through signing up, is never swept.
const GRACE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;

export type TOrphanSweepConfig = {
  // Candidates locked and checked per transaction.
  batchSize: number;
  // Bounds one run; whatever is left waits for the next.
  maxDeleted: number;
};

const DEFAULT_CONFIG: TOrphanSweepConfig = { batchSize: 1000, maxDeleted: 50_000 };

// Accounts are created in User Accounts' transaction and their org membership is added in Organizations' own, so a
// crash or a refused add between the two leaves an account nobody can reach. A retry reuses it; this removes the rest.
export type TOrphanSweepService = {
  sweep(now?: Date): Promise<{ deleted: number }>;
};

export class OrphanSweepService implements TOrphanSweepService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TUserStores>,
    private readonly membershipService: Pick<TMembershipService, "within">,
    private readonly config: TOrphanSweepConfig = DEFAULT_CONFIG
  ) {}

  // Pending invitations stay candidates without being orphans, so the scan pages on by id past them instead of
  // stopping when a batch deletes little, and only deletions count against the run's bound.
  async sweep(now: Date = new Date()): Promise<{ deleted: number }> {
    const updatedBefore = new Date(now.getTime() - GRACE_PERIOD_MS);
    const { batchSize, maxDeleted } = this.config;
    let deleted = 0;
    let afterId: string | undefined;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const batch = await this.sweepBatch({ updatedBefore, afterId, limit: batchSize });
      deleted += batch.count;
      if (batch.candidates.length < batchSize) return { deleted };
      if (deleted >= maxDeleted) break;
      afterId = batch.candidates[batch.candidates.length - 1];
    }
    logger.warn(`cron[user-orphan-sweep]: hit the ${maxDeleted} row limit; the remainder waits for the next run`);
    return { deleted };
  }

  private sweepBatch(input: {
    updatedBefore: Date;
    afterId?: string;
    limit: number;
  }): Promise<{ candidates: string[]; count: number }> {
    return this.transactionRunner.run(async ({ stores, tx }) => {
      const candidates = await stores.userStore.lockOrphanCandidates(input);
      if (!candidates.length) return { candidates, count: 0 };
      // A membership insert for a locked candidate waits for this commit. One committed before the lock is visible to
      // this later statement, and one still uncommitted then held the row, so it was skipped.
      const members = await this.membershipService.within(tx).findUsersWithAnyMembership(candidates);
      const orphans = candidates.filter((userId) => !members.has(userId));
      const count = await stores.userStore.deleteOrphans({ userIds: orphans, updatedBefore: input.updatedBefore });
      return { candidates, count };
    });
  }
}
