import { NotificationType, UserNotification } from "../models/user-notification";
import { TUserNotificationStore } from "../services/dependencies";

export type TUserNotificationStoreHarness = {
  store: TUserNotificationStore;
  // Runs the work on a store bound to one transaction.
  transaction: <T>(work: (store: TUserNotificationStore) => Promise<T>) => Promise<T>;
  // Postgres needs real user and org rows behind these ids.
  newUser: () => Promise<string>;
  newOrg: () => Promise<string>;
};

type TSetup = () => Promise<TUserNotificationStoreHarness>;

const DAY_MS = 24 * 60 * 60_000;

const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

const notificationFor = (
  userId: string,
  {
    orgId = null,
    createdAt = new Date(),
    isRead = false
  }: { orgId?: string | null; createdAt?: Date; isRead?: boolean } = {}
) =>
  UserNotification.restore({
    ...UserNotification.create({
      userId,
      orgId,
      type: NotificationType.IMPORT_FAILED,
      title: "Import failed"
    }).toJSON(),
    createdAt,
    isRead
  });

const everything = { createdFrom: new Date(0), createdBefore: new Date(Date.now() + DAY_MS), limit: 100 };

export const describeUserNotificationStoreContract = (name: string, setup: TSetup) => {
  describe(`${name} user notification contract`, () => {
    test("should store a notification as it was created", async () => {
      // Setup
      const { store, newUser, newOrg } = await setup();
      const notification = UserNotification.create({
        userId: await newUser(),
        orgId: await newOrg(),
        type: NotificationType.SECRET_SYNC_FAILED,
        title: "Sync failed",
        body: "The **sync** failed",
        link: "/organizations/org/projects"
      });

      // Action
      await store.insert([notification]);

      // Assert
      expect((await store.findById(notification.id))?.toJSON()).toEqual(notification.toJSON());
    });

    test("should find nothing for an id that was never stored", async () => {
      // Setup
      const { store } = await setup();

      // Assert
      expect(await store.findById("1f0d6f0e-6b1c-4a52-9a36-0c7f1b1d0a11")).toBeNull();
    });

    test("should list a user's notifications for the org and the ones tied to no org, newest first", async () => {
      // Setup
      const { store, newUser, newOrg } = await setup();
      const [userId, otherUserId, orgId, otherOrgId] = [
        await newUser(),
        await newUser(),
        await newOrg(),
        await newOrg()
      ];
      const inOrg = notificationFor(userId, { orgId, createdAt: daysAgo(2) });
      const everywhere = notificationFor(userId, { createdAt: daysAgo(1) });
      await store.insert([
        inOrg,
        everywhere,
        notificationFor(userId, { orgId: otherOrgId }),
        notificationFor(otherUserId, { orgId })
      ]);

      // Action
      const listed = await store.listVisible({ userId, orgId, ...everything });

      // Assert
      expect(listed.map((notification) => notification.id)).toEqual([everywhere.id, inOrg.id]);
    });

    test("should list only what was created inside the window, up to the limit", async () => {
      // Setup
      const { store, newUser, newOrg } = await setup();
      const [userId, orgId] = [await newUser(), await newOrg()];
      const [old, middle, recent] = [10, 5, 1].map((days) => notificationFor(userId, { createdAt: daysAgo(days) }));
      await store.insert([old, middle, recent]);

      // Action
      const inWindow = await store.listVisible({
        userId,
        orgId,
        createdFrom: middle.createdAt,
        createdBefore: recent.createdAt,
        limit: 100
      });
      const limited = await store.listVisible({ userId, orgId, ...everything, limit: 2 });

      // Assert
      expect(inWindow.map((notification) => notification.id)).toEqual([middle.id]);
      expect(limited.map((notification) => notification.id)).toEqual([recent.id, middle.id]);
    });

    test("should save a change to the read state", async () => {
      // Setup
      const { store, newUser } = await setup();
      const notification = notificationFor(await newUser());
      await store.insert([notification]);

      // Action
      notification.markAsRead();
      const saved = await store.save(notification);

      // Assert
      const stored = await store.findById(notification.id);
      expect(stored?.isRead).toBe(true);
      expect(saved?.toJSON()).toEqual(stored?.toJSON());
    });

    test("should save nothing for a notification that is no longer stored", async () => {
      // Setup
      const { store, newUser } = await setup();
      const notification = notificationFor(await newUser());

      // Action
      const saved = await store.save(notification);

      // Assert
      expect(saved).toBeNull();
      expect(await store.findById(notification.id)).toBeNull();
    });

    test("should delete one notification and leave the rest", async () => {
      // Setup
      const { store, newUser } = await setup();
      const userId = await newUser();
      const [removed, kept] = [notificationFor(userId), notificationFor(userId)];
      await store.insert([removed, kept]);

      // Action
      await store.delete(removed);

      // Assert
      expect(await store.findById(removed.id)).toBeNull();
      expect(await store.findById(kept.id)).not.toBeNull();
    });

    test("should mark as read only what the user sees in the org", async () => {
      // Setup
      const { store, newUser, newOrg } = await setup();
      const [userId, otherUserId, orgId, otherOrgId] = [
        await newUser(),
        await newUser(),
        await newOrg(),
        await newOrg()
      ];
      const inOrg = notificationFor(userId, { orgId });
      const everywhere = notificationFor(userId);
      const inOtherOrg = notificationFor(userId, { orgId: otherOrgId });
      const someoneElses = notificationFor(otherUserId, { orgId });
      await store.insert([inOrg, everywhere, inOtherOrg, someoneElses]);

      // Action
      await store.markAllVisibleAsRead({ userId, orgId });

      // Assert
      const isRead = async (notification: UserNotification) => (await store.findById(notification.id))?.isRead;
      expect(await Promise.all([inOrg, everywhere, inOtherOrg, someoneElses].map(isRead))).toEqual([
        true,
        true,
        false,
        false
      ]);
    });

    test("should delete only the read notifications the user sees in the org", async () => {
      // Setup
      const { store, newUser, newOrg } = await setup();
      const [userId, otherUserId, orgId, otherOrgId] = [
        await newUser(),
        await newUser(),
        await newOrg(),
        await newOrg()
      ];
      const read = notificationFor(userId, { orgId, isRead: true });
      const readEverywhere = notificationFor(userId, { isRead: true });
      const unread = notificationFor(userId, { orgId });
      const readInOtherOrg = notificationFor(userId, { orgId: otherOrgId, isRead: true });
      const someoneElses = notificationFor(otherUserId, { orgId, isRead: true });
      await store.insert([read, readEverywhere, unread, readInOtherOrg, someoneElses]);

      // Action
      await store.deleteVisibleRead({ userId, orgId });

      // Assert
      const exists = async (notification: UserNotification) => (await store.findById(notification.id)) !== null;
      expect(await Promise.all([read, readEverywhere, unread, readInOtherOrg, someoneElses].map(exists))).toEqual([
        false,
        false,
        true,
        true,
        true
      ]);
    });

    test("should delete what was created before the cutoff, a batch at a time", async () => {
      // Setup
      const { store, transaction, newUser } = await setup();
      const userId = await newUser();
      const expired = [90, 80, 70].map((days) => notificationFor(userId, { createdAt: daysAgo(days) }));
      const kept = notificationFor(userId, { createdAt: daysAgo(50) });
      await store.insert([...expired, kept]);
      // Pruning ignores the user, and the Postgres store shares one database across this file's tests, so the
      // cutoff sits older than anything the other tests insert.
      const prune = () => transaction((bound) => bound.deleteCreatedBefore(daysAgo(60), 2));

      // Action
      const batches = [await prune(), await prune(), await prune()];

      // Assert
      expect(batches).toEqual([2, 1, 0]);
      expect(await store.findById(kept.id)).not.toBeNull();
    });
  });
};
