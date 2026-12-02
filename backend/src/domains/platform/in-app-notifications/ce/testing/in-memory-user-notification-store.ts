import { UserNotification } from "../models/user-notification";
import { TInboxScope, TUserNotificationStore } from "../services/dependencies";

const isVisible = (notification: UserNotification, { userId, orgId }: TInboxScope) =>
  notification.belongsTo(userId) && notification.isVisibleIn(orgId);

const copy = (notification: UserNotification) => UserNotification.restore(notification.toJSON());

export class InMemoryUserNotificationStore implements TUserNotificationStore {
  private notifications: UserNotification[] = [];

  async insert(notifications: UserNotification[]): Promise<void> {
    this.notifications.push(...notifications.map(copy));
  }

  async findById(id: string): Promise<UserNotification | null> {
    const found = this.notifications.find((notification) => notification.id === id);
    return found ? copy(found) : null;
  }

  async listVisible({
    createdFrom,
    createdBefore,
    limit,
    ...scope
  }: TInboxScope & { createdFrom: Date; createdBefore: Date; limit: number }): Promise<UserNotification[]> {
    return this.notifications
      .filter(
        (notification) =>
          isVisible(notification, scope) &&
          notification.createdAt >= createdFrom &&
          notification.createdAt < createdBefore
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map(copy);
  }

  async save(notification: UserNotification): Promise<UserNotification | null> {
    const index = this.notifications.findIndex((stored) => stored.id === notification.id);
    if (index === -1) return null;
    this.notifications[index] = copy(notification);
    return copy(notification);
  }

  async delete(notification: UserNotification): Promise<void> {
    this.notifications = this.notifications.filter((stored) => stored.id !== notification.id);
  }

  async markAllVisibleAsRead(scope: TInboxScope): Promise<void> {
    this.notifications.filter((notification) => isVisible(notification, scope)).forEach((n) => n.markAsRead());
  }

  async deleteVisibleRead(scope: TInboxScope): Promise<void> {
    this.notifications = this.notifications.filter(
      (notification) => !(isVisible(notification, scope) && notification.isRead)
    );
  }

  async deleteCreatedBefore(cutoff: Date, limit: number): Promise<number> {
    const expired = this.notifications
      .filter((notification) => notification.createdAt < cutoff)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
    this.notifications = this.notifications.filter((notification) => !expired.includes(notification));
    return expired.length;
  }

  // Copies, oldest first.
  all(): UserNotification[] {
    return this.notifications.map(copy);
  }

  snapshot(): unknown {
    return this.notifications.map(copy);
  }

  restore(snapshot: unknown): void {
    this.notifications = (snapshot as UserNotification[]).map(copy);
  }
}
