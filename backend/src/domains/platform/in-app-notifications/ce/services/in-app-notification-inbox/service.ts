import { EntityNotFoundError } from "@app/domains/lib/errors";
import type { TTransactionRunner } from "@app/domains/lib/transactions";

import { UserNotification } from "../../models/user-notification";
import { TInboxScope, TInAppNotificationsStores, TUserNotificationStore } from "../dependencies";

const INBOX_PAGE_SIZE = 1000;

export type TNotificationOwnerInput = { userId: string; notificationId: string };

// What a user does with their own inbox. Every method acts for `userId` only, so there is no permission to check.
export type TInAppNotificationInboxService = {
  listNotifications(scope: TInboxScope): Promise<UserNotification[]>;
  changeReadState(input: TNotificationOwnerInput & { isRead: boolean }): Promise<UserNotification>;
  markAllAsRead(scope: TInboxScope): Promise<void>;
  deleteNotification(input: TNotificationOwnerInput): Promise<UserNotification>;
  deleteReadNotifications(scope: TInboxScope): Promise<void>;
};

const notFound = () => new EntityNotFoundError({ message: "Notification not found" });

// Someone else's notification gets the same answer as a missing one.
const findOwned = async (stores: TInAppNotificationsStores, { userId, notificationId }: TNotificationOwnerInput) => {
  const notification = await stores.userNotificationStore.findById(notificationId);
  if (!notification?.belongsTo(userId)) throw notFound();
  return notification;
};

export class InAppNotificationInboxService implements TInAppNotificationInboxService {
  constructor(
    private readonly userNotificationStore: TUserNotificationStore,
    private readonly transactionRunner: TTransactionRunner<TInAppNotificationsStores>
  ) {}

  listNotifications(scope: TInboxScope): Promise<UserNotification[]> {
    const now = new Date();
    return this.userNotificationStore.listVisible({
      ...scope,
      createdFrom: UserNotification.retentionCutoff(now),
      createdBefore: now,
      limit: INBOX_PAGE_SIZE
    });
  }

  changeReadState({ isRead, ...owner }: TNotificationOwnerInput & { isRead: boolean }): Promise<UserNotification> {
    return this.transactionRunner.run(async ({ stores }) => {
      const notification = await findOwned(stores, owner);
      if (isRead) notification.markAsRead();
      else notification.markAsUnread();
      const saved = await stores.userNotificationStore.save(notification);
      if (!saved) throw notFound();
      return saved;
    });
  }

  markAllAsRead(scope: TInboxScope): Promise<void> {
    return this.userNotificationStore.markAllVisibleAsRead(scope);
  }

  deleteNotification(owner: TNotificationOwnerInput): Promise<UserNotification> {
    return this.transactionRunner.run(async ({ stores }) => {
      const notification = await findOwned(stores, owner);
      await stores.userNotificationStore.delete(notification);
      return notification;
    });
  }

  deleteReadNotifications(scope: TInboxScope): Promise<void> {
    return this.userNotificationStore.deleteVisibleRead(scope);
  }
}
