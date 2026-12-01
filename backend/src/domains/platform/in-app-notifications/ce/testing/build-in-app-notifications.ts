import { TDomainQueue } from "@app/domains/lib/jobs";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { TInAppNotificationsStores } from "../services/dependencies";
import { DeliveryQueue, InAppNotificationsQueues } from "../services/helpers/delivery-queue";
import { InAppNotificationInboxService } from "../services/in-app-notification-inbox/service";
import { InAppNotificationService, TCreateUserNotificationInput } from "../services/in-app-notification/service";
import { InMemoryUserNotificationStore } from "./in-memory-user-notification-store";

// The real services on an in-memory store. Sent notifications reach the inbox on `queue.drain()`.
export const buildInAppNotifications = () => {
  const userNotificationStore = new InMemoryUserNotificationStore();
  const transactionRunner = new InMemoryTransactionRunner<TInAppNotificationsStores>(
    userNotificationStore,
    (locks) => ({
      userNotificationStore,
      locks
    })
  );
  const queue = new FakeQueue();
  const inAppNotificationService = new InAppNotificationService(
    userNotificationStore,
    transactionRunner,
    new DeliveryQueue(queue as unknown as TDomainQueue)
  );
  const inAppNotificationInboxService = new InAppNotificationInboxService(userNotificationStore, transactionRunner);
  queue.start(InAppNotificationsQueues.delivery, (job) =>
    inAppNotificationService.deliverUserNotifications(
      (job.data as { notifications: TCreateUserNotificationInput[] }).notifications
    )
  );

  return { inAppNotificationService, inAppNotificationInboxService, userNotificationStore, transactionRunner, queue };
};
