import { NotificationType, UserNotification } from "../../models/user-notification";
import { buildInAppNotifications } from "../../testing/build-in-app-notifications";

vi.mock("@app/lib/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
}));

const DAY_MS = 24 * 60 * 60_000;

const input = { userId: "user-1", orgId: "org-1", type: NotificationType.IMPORT_FAILED, title: "Import failed" };

describe("InAppNotificationService", () => {
  test("should put nothing in the inbox until the queued job runs", async () => {
    // Setup
    const { inAppNotificationService, userNotificationStore, queue } = buildInAppNotifications();

    // Action
    await inAppNotificationService.createUserNotifications([input, { ...input, userId: "user-2" }]);

    // Assert
    expect(userNotificationStore.all()).toHaveLength(0);
    expect(queue.jobs).toHaveLength(1);
    await queue.drain();
    expect(userNotificationStore.all().map((notification) => notification.userId)).toEqual(["user-1", "user-2"]);
  });

  test("should deliver each notification unread", async () => {
    // Setup
    const { inAppNotificationService, userNotificationStore } = buildInAppNotifications();

    // Action
    await inAppNotificationService.deliverUserNotifications([{ ...input, body: "Details", link: "/import" }]);

    // Assert
    expect(userNotificationStore.all()[0].toJSON()).toMatchObject({
      ...input,
      body: "Details",
      link: "/import",
      isRead: false
    });
  });

  test("should deliver none of a batch holding a notification the inbox cannot store", async () => {
    // Setup
    const { inAppNotificationService, userNotificationStore } = buildInAppNotifications();

    // Action
    const delivery = inAppNotificationService.deliverUserNotifications([input, { ...input, title: "a".repeat(300) }]);

    // Assert
    await expect(delivery).rejects.toThrow("Notification title cannot be longer than 255 characters");
    expect(userNotificationStore.all()).toHaveLength(0);
  });

  test("should prune notifications past retention and keep the rest", async () => {
    // Setup
    const { inAppNotificationService, userNotificationStore } = buildInAppNotifications();
    const createdDaysAgo = (days: number) =>
      UserNotification.restore({
        ...UserNotification.create(input).toJSON(),
        createdAt: new Date(Date.now() - days * DAY_MS)
      });
    const [expired, recent] = [createdDaysAgo(120), createdDaysAgo(30)];
    await userNotificationStore.insert([expired, recent]);

    // Action
    await inAppNotificationService.pruneExpiredNotifications();

    // Assert
    expect(userNotificationStore.all().map((notification) => notification.id)).toEqual([recent.id]);
  });

  test("should stop pruning after three failed batches in a row", async () => {
    // Setup
    const { inAppNotificationService, userNotificationStore } = buildInAppNotifications();
    const deleteCreatedBefore = vi
      .spyOn(userNotificationStore, "deleteCreatedBefore")
      .mockRejectedValue(new Error("statement timeout"));

    // Action
    await inAppNotificationService.pruneExpiredNotifications();

    // Assert
    expect(deleteCreatedBefore).toHaveBeenCalledTimes(3);
  });
});
