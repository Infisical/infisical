import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { UserNotification } from "../models/user-notification";

export type TInboxScope = { userId: string; orgId: string };

export type TUserNotificationStore = {
  insert(notifications: UserNotification[]): Promise<void>;
  findById(id: string, options?: TReadOptions): Promise<UserNotification | null>;
  // Newest first. Includes the ones tied to no org.
  listVisible(
    query: TInboxScope & { createdFrom: Date; createdBefore: Date; limit: number },
    options?: TReadOptions
  ): Promise<UserNotification[]>;
  // Returns the stored row, since the DB sets `updatedAt`. Null if the row is gone.
  save(notification: UserNotification): Promise<UserNotification | null>;
  delete(notification: UserNotification): Promise<void>;
  markAllVisibleAsRead(scope: TInboxScope): Promise<void>;
  deleteVisibleRead(scope: TInboxScope): Promise<void>;
  // Returns how many it removed. Uses SET LOCAL for the statement timeout, so only call it inside a transaction.
  deleteCreatedBefore(cutoff: Date, limit: number): Promise<number>;
};

export type TInAppNotificationsStores = {
  userNotificationStore: TUserNotificationStore;
  locks: TStoreLocks;
};
