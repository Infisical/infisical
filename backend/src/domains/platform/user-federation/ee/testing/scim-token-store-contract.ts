import { randomUUID } from "node:crypto";

import { ScimToken } from "../models/scim-token";
import { TScimTokenStore } from "../services/dependencies";
import { InMemoryScimTokenStore } from "./in-memory-scim-token-store";

const DAY_MS = 86400 * 1000;

// Tokens belong to an org, which each backend makes its own way.
export type TScimTokenStoreFixture = {
  scimTokenStore: TScimTokenStore;
  newOrg: () => Promise<string>;
};

export const inMemoryScimTokenStoreFixture = async (): Promise<TScimTokenStoreFixture> => ({
  scimTokenStore: new InMemoryScimTokenStore(),
  newOrg: async () => randomUUID()
});

const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

export const describeScimTokenStoreContract = (name: string, setup: () => Promise<TScimTokenStoreFixture>) => {
  describe(`ScimTokenStore contract: ${name}`, () => {
    test("should insert tokens, find one by id and list an org's", async () => {
      // Setup
      const { scimTokenStore, newOrg } = await setup();
      const [orgId, otherOrgId] = await Promise.all([newOrg(), newOrg()]);
      const token = await scimTokenStore.insert(ScimToken.create({ orgId, description: "okta", ttlDays: 30 }));
      await scimTokenStore.insert(ScimToken.create({ orgId: otherOrgId, description: "other", ttlDays: 0 }));

      // Action
      const found = await scimTokenStore.findById(token.id);
      const listed = await scimTokenStore.listByOrgId(orgId);

      // Assert
      expect(found?.toJSON()).toMatchObject({ orgId, description: "okta", ttlDays: 30, expiryNotificationSent: false });
      expect(listed.map((entry) => entry.id)).toEqual([token.id]);
    });

    test("should find nothing for an id that isn't a UUID or doesn't exist", async () => {
      // Setup
      const { scimTokenStore } = await setup();

      // Action
      const notUuid = await scimTokenStore.findById("not-a-uuid");
      const missing = await scimTokenStore.findById(randomUUID());

      // Assert
      expect(notUuid).toBeNull();
      expect(missing).toBeNull();
    });

    test("should list tokens expiring within a week and not yet notified", async () => {
      // Setup
      const { scimTokenStore, newOrg } = await setup();
      const orgId = await newOrg();
      const expiring = await scimTokenStore.insert(
        ScimToken.create({ orgId, description: "expiring", ttlDays: 30 }, daysAgo(27))
      );
      const notified = await scimTokenStore.insert(
        ScimToken.create({ orgId, description: "notified", ttlDays: 30 }, daysAgo(27))
      );
      await scimTokenStore.markExpiryNotified([notified.id]);
      await scimTokenStore.insert(ScimToken.create({ orgId, description: "later", ttlDays: 30 }, daysAgo(1)));
      await scimTokenStore.insert(ScimToken.create({ orgId, description: "expired", ttlDays: 30 }, daysAgo(31)));
      await scimTokenStore.insert(ScimToken.create({ orgId, description: "forever", ttlDays: 0 }, daysAgo(400)));

      // Action
      const listed = await scimTokenStore.listExpiring({ limit: 100, offset: 0 });

      // Assert
      expect(listed.filter((entry) => entry.orgId === orgId).map((entry) => entry.toJSON())).toEqual([
        expiring.toJSON()
      ]);
      expect((await scimTokenStore.findById(notified.id))?.isExpiryNotified).toBe(true);
    });

    test("should page expiring tokens by id", async () => {
      // Setup
      const { scimTokenStore, newOrg } = await setup();
      const orgId = await newOrg();
      const tokens = await Promise.all(
        [1, 2, 3].map(() =>
          scimTokenStore.insert(ScimToken.create({ orgId, description: "x", ttlDays: 30 }, daysAgo(27)))
        )
      );
      const ours = new Set(tokens.map(({ id }) => id));

      // Action
      const listed = await scimTokenStore.listExpiring({ limit: 10_000, offset: 0 });
      const offsetBy = await scimTokenStore.listExpiring({ limit: 10_000, offset: 1 });

      // Assert
      const ids = listed.map(({ id }) => id);
      expect(ids).toEqual([...ids].sort());
      expect(ids.filter((id) => ours.has(id))).toEqual([...ours].sort());
      expect(offsetBy.map(({ id }) => id)).toEqual(ids.slice(1));
    });

    test("should return the deleted token, and null for one already gone", async () => {
      // Setup
      const { scimTokenStore, newOrg } = await setup();
      const token = await scimTokenStore.insert(
        ScimToken.create({ orgId: await newOrg(), description: "okta", ttlDays: 30 })
      );

      // Action
      const deleted = await scimTokenStore.delete(token.id);
      const again = await scimTokenStore.delete(token.id);

      // Assert
      expect(deleted?.id).toBe(token.id);
      expect(again).toBeNull();
      expect(await scimTokenStore.findById(token.id)).toBeNull();
    });
  });
};
