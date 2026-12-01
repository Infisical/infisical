import { RuleViolationError } from "@app/domains/lib/errors";

import { NotificationType, UserNotification } from "./user-notification";

const input = { userId: "user-1", type: NotificationType.IMPORT_FAILED, title: "Import failed" };

describe("UserNotification", () => {
  test("should start unread, tied to no org, with the optional fields empty", () => {
    // Action
    const notification = UserNotification.create(input);

    // Assert
    expect(notification.toJSON()).toMatchObject({ ...input, orgId: null, body: null, link: null, isRead: false });
    expect(notification.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("should refuse a title or link the column cannot hold", () => {
    // Assert
    expect(() => UserNotification.create({ ...input, title: "a".repeat(256) })).toThrow(RuleViolationError);
    expect(() => UserNotification.create({ ...input, link: `/${"a".repeat(255)}` })).toThrow(RuleViolationError);
  });

  // Postgres counts characters, so an emoji is one even though it is two UTF-16 units.
  test("should count a title's length in characters", () => {
    // Assert
    expect(() => UserNotification.create({ ...input, title: "🔔".repeat(255) })).not.toThrow();
  });

  test("should show an org's notification only in that org, and one without an org everywhere", () => {
    // Setup
    const scoped = UserNotification.create({ ...input, orgId: "org-1" });
    const unscoped = UserNotification.create(input);

    // Assert
    expect(scoped.isVisibleIn("org-1")).toBe(true);
    expect(scoped.isVisibleIn("org-2")).toBe(false);
    expect(unscoped.isVisibleIn("org-2")).toBe(true);
  });

  test("should belong only to the user it was sent to", () => {
    // Setup
    const notification = UserNotification.create(input);

    // Assert
    expect(notification.belongsTo("user-1")).toBe(true);
    expect(notification.belongsTo("user-2")).toBe(false);
  });

  test("should move between read and unread", () => {
    // Setup
    const notification = UserNotification.create(input);

    // Action and assert
    notification.markAsRead();
    expect(notification.isRead).toBe(true);
    notification.markAsUnread();
    expect(notification.toJSON().isRead).toBe(false);
  });

  test("should expire three months after it was created", () => {
    // Setup
    const now = new Date("2026-06-15T12:00:00Z");
    const createdAt = (iso: string) =>
      UserNotification.restore({ ...UserNotification.create(input).toJSON(), createdAt: new Date(iso) });

    // Assert
    expect(UserNotification.retentionCutoff(now)).toEqual(new Date("2026-03-15T12:00:00Z"));
    expect(createdAt("2026-03-15T11:59:59Z").isExpired(now)).toBe(true);
    expect(createdAt("2026-03-15T12:00:00Z").isExpired(now)).toBe(false);
  });
});
