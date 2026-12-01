import { TCreateUserNotificationInput, TInAppNotificationService } from "../services/in-app-notification/service";

// Records what was sent, for tests of code that notifies users.
export class FakeInAppNotificationService implements TInAppNotificationService {
  sent: TCreateUserNotificationInput[] = [];

  prunes = 0;

  createUserNotifications = async (notifications: TCreateUserNotificationInput[]) => {
    this.sent.push(...notifications);
  };

  deliverUserNotifications = async (notifications: TCreateUserNotificationInput[]) => {
    this.sent.push(...notifications);
  };

  pruneExpiredNotifications = async () => {
    this.prunes += 1;
  };

  sentTo(userId: string): TCreateUserNotificationInput[] {
    return this.sent.filter((notification) => notification.userId === userId);
  }
}
