import type { TTransactionRunner } from "@app/domains/lib/transactions";
import { logger } from "@app/lib/logger";

import { UserNotification } from "../../models/user-notification";
import { TInAppNotificationsStores, TUserNotificationStore } from "../dependencies";
import { DeliveryQueue, TCreateUserNotificationInput } from "../helpers/delivery-queue";

export type { TCreateUserNotificationInput } from "../helpers/delivery-queue";

const PRUNE_BATCH_SIZE = 10_000;
const PRUNE_MAX_CONSECUTIVE_FAILURES = 3;
const PRUNE_PAUSE_MS = 10;

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

// What the rest of the backend does with notifications: send them, and let them expire.
export type TInAppNotificationService = {
  // Queues them and returns; a worker writes them to the inboxes.
  createUserNotifications(notifications: TCreateUserNotificationInput[]): Promise<void>;
  deliverUserNotifications(notifications: TCreateUserNotificationInput[]): Promise<void>;
  pruneExpiredNotifications(): Promise<void>;
};

export class InAppNotificationService implements TInAppNotificationService {
  constructor(
    private readonly userNotificationStore: TUserNotificationStore,
    private readonly transactionRunner: TTransactionRunner<TInAppNotificationsStores>,
    private readonly deliveryQueue: DeliveryQueue
  ) {}

  async createUserNotifications(notifications: TCreateUserNotificationInput[]): Promise<void> {
    await this.deliveryQueue.enqueue(notifications);
  }

  async deliverUserNotifications(notifications: TCreateUserNotificationInput[]): Promise<void> {
    await this.userNotificationStore.insert(notifications.map((notification) => UserNotification.create(notification)));
  }

  // One short transaction per batch, so a large backlog never holds one connection or lock for long. Gives up
  // after a few failures in a row and leaves the rest for the next run.
  async pruneExpiredNotifications(): Promise<void> {
    const cutoff = UserNotification.retentionCutoff(new Date());
    let deleted = 0;
    let consecutiveFailures = 0;

    logger.info("daily-resource-cleanup: prune notifications started");
    do {
      try {
        // eslint-disable-next-line no-await-in-loop -- batches run one after another on purpose
        deleted = await this.transactionRunner.run(({ stores }) =>
          stores.userNotificationStore.deleteCreatedBefore(cutoff, PRUNE_BATCH_SIZE)
        );
        consecutiveFailures = 0;
      } catch (error) {
        consecutiveFailures += 1;
        deleted = 0;
        logger.error(error, "Failed to delete notification on pruning. Retrying...");
      }
      // eslint-disable-next-line no-await-in-loop
      await pause(PRUNE_PAUSE_MS);
    } while (deleted > 0 || (consecutiveFailures > 0 && consecutiveFailures < PRUNE_MAX_CONSECUTIVE_FAILURES));

    if (consecutiveFailures >= PRUNE_MAX_CONSECUTIVE_FAILURES) {
      logger.error(
        `daily-resource-cleanup: prune notifications completed with persistent errors after ${PRUNE_MAX_CONSECUTIVE_FAILURES} retries. Some notifications might not have been pruned.`
      );
    } else {
      logger.info("daily-resource-cleanup: prune notifications completed");
    }
  }
}
