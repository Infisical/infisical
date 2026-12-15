# In-app notifications domain

Owns the in-app inbox: the `user_notifications` table, the `user-notification` queue and
`/api/v1/notifications`. Email, Slack, webhooks and "notify me when X happens" rules are Alerting
(`src/domains/platform/alerting/`), not this domain.

- **Sending:** call `inAppNotificationService.createUserNotifications([...])` (`domains.inAppNotifications`) after your own
  commit. It only enqueues; the worker registered in `InAppNotificationsModule.start()` builds each `UserNotification`
  and inserts the batch, so a notification the model refuses (title or link over 255 characters) fails the job,
  never the sender. Keep it that way: senders call this from flows that must not fail because of a notification.
- **Job payload is frozen:** `TCreateUserNotificationInput` is what sits in the queue, and old pods read and write
  it during a rolling deploy. Add optional fields only.
- **A new kind of notification** adds a member to `NotificationType` (`models/user-notification.ts`).
- **Org scope:** a notification without `orgId` shows in every org the user opens. Set it whenever the link is
  org-scoped. `isVisibleIn` on the model and `visibleIn` in the store are the same rule; change them together.
- **Retention is three months** (`UserNotification.retentionCutoff`): the inbox stops listing older rows and
  `pruneExpiredNotifications` deletes them. The legacy daily cleanup cron (`resource-cleanup-queue.ts`) calls it.
- **The inbox service takes a user id, not an actor,** and checks no permission: every method acts on that user's
  own rows, and another user's notification answers as not found (`belongsTo`).
- **`user_notifications` is partitioned by `createdAt`** with the primary key `(id, createdAt)`. The stores look a
  row up by `id` alone, which is unique because the model generates it.
