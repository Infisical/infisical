import { EntityNotFoundError } from "@app/domains/lib/errors";

import { NotificationType, UserNotification } from "../../models/user-notification";
import { buildInAppNotifications } from "../../testing/build-in-app-notifications";

const DAY_MS = 24 * 60 * 60_000;

const owner = { userId: "user-1", orgId: "org-1" };

const setup = async (...notifications: UserNotification[]) => {
  const built = buildInAppNotifications();
  await built.userNotificationStore.insert(notifications);
  return built;
};

const notificationFor = (
  userId: string,
  { orgId = "org-1", createdDaysAgo = 0 }: { orgId?: string | null; createdDaysAgo?: number } = {}
) =>
  UserNotification.restore({
    ...UserNotification.create({
      userId,
      orgId,
      type: NotificationType.IMPORT_FAILED,
      title: "Import failed"
    }).toJSON(),
    createdAt: new Date(Date.now() - createdDaysAgo * DAY_MS - 1)
  });

describe("InAppNotificationInboxService", () => {
  test("should list what the user sees in the org, newest first, without what is past retention", async () => {
    // Setup
    const older = notificationFor(owner.userId, { createdDaysAgo: 2 });
    const newer = notificationFor(owner.userId, { orgId: null, createdDaysAgo: 1 });
    const { inAppNotificationInboxService } = await setup(
      older,
      newer,
      notificationFor(owner.userId, { createdDaysAgo: 120 }),
      notificationFor(owner.userId, { orgId: "org-2" }),
      notificationFor("user-2")
    );

    // Action
    const listed = await inAppNotificationInboxService.listNotifications(owner);

    // Assert
    expect(listed.map((notification) => notification.id)).toEqual([newer.id, older.id]);
  });

  test("should mark a notification read and unread again", async () => {
    // Setup
    const notification = notificationFor(owner.userId);
    const { inAppNotificationInboxService, userNotificationStore } = await setup(notification);
    const target = { userId: owner.userId, notificationId: notification.id };

    // Action
    const read = await inAppNotificationInboxService.changeReadState({ ...target, isRead: true });

    // Assert
    expect(read.isRead).toBe(true);
    expect((await userNotificationStore.findById(notification.id))?.isRead).toBe(true);
    const unread = await inAppNotificationInboxService.changeReadState({ ...target, isRead: false });
    expect(unread.isRead).toBe(false);
    expect((await userNotificationStore.findById(notification.id))?.isRead).toBe(false);
  });

  test("should answer another user's notification as not found and leave it alone", async () => {
    // Setup
    const notification = notificationFor("user-2");
    const { inAppNotificationInboxService, userNotificationStore } = await setup(notification);
    const target = { userId: owner.userId, notificationId: notification.id };

    // Action
    const change = inAppNotificationInboxService.changeReadState({ ...target, isRead: true });
    const removal = inAppNotificationInboxService.deleteNotification(target);

    // Assert
    await expect(change).rejects.toThrow(EntityNotFoundError);
    await expect(removal).rejects.toThrow("Notification not found");
    expect((await userNotificationStore.findById(notification.id))?.isRead).toBe(false);
  });

  test("should delete a notification and return it", async () => {
    // Setup
    const notification = notificationFor(owner.userId);
    const { inAppNotificationInboxService, userNotificationStore } = await setup(notification);

    // Action
    const deleted = await inAppNotificationInboxService.deleteNotification({
      userId: owner.userId,
      notificationId: notification.id
    });

    // Assert
    expect(deleted.toJSON()).toEqual(notification.toJSON());
    expect(userNotificationStore.all()).toHaveLength(0);
  });

  test("should mark everything in the inbox read, then clear it, without touching another org or user", async () => {
    // Setup
    const inOtherOrg = notificationFor(owner.userId, { orgId: "org-2" });
    const someoneElses = notificationFor("user-2");
    const { inAppNotificationInboxService, userNotificationStore } = await setup(
      notificationFor(owner.userId),
      notificationFor(owner.userId, { orgId: null }),
      inOtherOrg,
      someoneElses
    );

    // Action
    await inAppNotificationInboxService.markAllAsRead(owner);
    await inAppNotificationInboxService.deleteReadNotifications(owner);

    // Assert
    const left = userNotificationStore.all();
    expect(left.map((notification) => notification.id)).toEqual([inOtherOrg.id, someoneElses.id]);
    expect(left.every((notification) => !notification.isRead)).toBe(true);
  });

  test("should keep unread notifications when clearing the inbox", async () => {
    // Setup
    const unread = notificationFor(owner.userId);
    const { inAppNotificationInboxService, userNotificationStore } = await setup(unread);

    // Action
    await inAppNotificationInboxService.deleteReadNotifications(owner);

    // Assert
    expect(userNotificationStore.all().map((notification) => notification.id)).toEqual([unread.id]);
  });
});
