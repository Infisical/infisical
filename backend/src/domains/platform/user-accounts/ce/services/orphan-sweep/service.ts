import { logger } from "@app/lib/logger";

import { TUserStore } from "../dependencies";

// Long enough that an invitation or sign-in which created an account and is still adding its membership, or a person
// halfway through signing up, is never swept.
const GRACE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;

const BATCH_SIZE = 1000;

// Bounds one run; whatever is left waits for the next.
const MAX_BATCHES = 50;

// Accounts are created in User Accounts' transaction and their org membership is added in Organizations' own, so a
// crash or a refused add between the two leaves an account nobody can reach. A retry reuses it; this removes the rest.
export type TOrphanSweepService = {
  sweep(now?: Date): Promise<{ deleted: number }>;
};

export class OrphanSweepService implements TOrphanSweepService {
  constructor(private readonly userStore: Pick<TUserStore, "deleteOrphans">) {}

  async sweep(now: Date = new Date()): Promise<{ deleted: number }> {
    const updatedBefore = new Date(now.getTime() - GRACE_PERIOD_MS);
    let deleted = 0;
    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      // eslint-disable-next-line no-await-in-loop
      const count = await this.userStore.deleteOrphans({ updatedBefore, limit: BATCH_SIZE });
      deleted += count;
      if (count < BATCH_SIZE) return { deleted };
    }
    logger.warn(
      `cron[user-orphan-sweep]: hit the ${MAX_BATCHES * BATCH_SIZE} row limit; the remainder waits for the next run`
    );
    return { deleted };
  }
}
