import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { UserNotification } from "../models/user-notification";

export type TInboxScope = { userId: string; orgId: string };

export type TUserNotificationStore = {
  insert(notifications: UserNotification[]): Promise<void>;
  findById(id: string, options?: TReadOptions): Promise<UserNotification | null>;
  // Newest first: the user's notifications for this org and the ones tied to no org.
  listVisible(
    query: TInboxScope & { createdFrom: Date; createdBefore: Date; limit: number },
    options?: TReadOptions
  ): Promise<UserNotification[]>;
  // Returns the notification as stored, since the database sets `updatedAt`, or null when the row is gone.
  save(notification: UserNotification): Promise<UserNotification | null>;
  delete(notification: UserNotification): Promise<void>;
  markAllVisibleAsRead(scope: TInboxScope): Promise<void>;
  deleteVisibleRead(scope: TInboxScope): Promise<void>;
  // Returns how many it removed, at most `limit`. Raises the statement timeout for its transaction, so only call
  // it inside one.
  deleteCreatedBefore(cutoff: Date, limit: number): Promise<number>;
};

export type TInAppNotificationsStores = {
  userNotificationStore: TUserNotificationStore;
  locks: TStoreLocks;
};
