import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainQueue } from "@app/domains/lib/jobs";
import { TransactionRunner } from "@app/domains/lib/transactions";

import { UserNotificationStore } from "./data-access/user-notification-store";
import { TInAppNotificationsStores } from "./services/dependencies";
import { DeliveryQueue, InAppNotificationsQueues } from "./services/helpers/delivery-queue";
import {
  InAppNotificationInboxService,
  TInAppNotificationInboxService
} from "./services/in-app-notification-inbox/service";
import { InAppNotificationService, TInAppNotificationService } from "./services/in-app-notification/service";

export { NotificationType, UserNotification } from "./models/user-notification";
export type { TUserNotificationRecord } from "./models/user-notification";
export { registerInAppNotificationsRouter } from "./router/in-app-notifications-router";
export type { TInAppNotificationsRouterServices } from "./router/in-app-notifications-router";
export type { TInboxScope } from "./services/dependencies";
export type { TCreateUserNotificationInput, TInAppNotificationService } from "./services/in-app-notification/service";
export type { TInAppNotificationInboxService } from "./services/in-app-notification-inbox/service";

export type TInAppNotificationsDeps = {
  db: TDbClient;
  queueService: TDomainQueue;
};

export class InAppNotificationsModule {
  readonly inAppNotificationService: TInAppNotificationService;

  readonly inAppNotificationInboxService: TInAppNotificationInboxService;

  constructor(private readonly deps: TInAppNotificationsDeps) {
    const { db } = deps;
    const userNotificationStore = new UserNotificationStore(poolStoreConnection(db));
    const transactionRunner = new TransactionRunner<TInAppNotificationsStores>(db, (trx, locks) => ({
      userNotificationStore: new UserNotificationStore(singleStoreConnection(trx)),
      locks
    }));

    this.inAppNotificationService = new InAppNotificationService(
      userNotificationStore,
      transactionRunner,
      new DeliveryQueue(deps.queueService)
    );
    this.inAppNotificationInboxService = new InAppNotificationInboxService(userNotificationStore, transactionRunner);
  }

  // Call once at boot.
  start(): void {
    this.deps.queueService.start(InAppNotificationsQueues.delivery, async (job) => {
      await this.inAppNotificationService.deliverUserNotifications(job.data.notifications);
    });
  }
}
