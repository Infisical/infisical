import { randomUUID } from "node:crypto";

import { ScimToken } from "../models/scim-token";
import { TScimTokenStore } from "../services/dependencies";
import { InMemoryScimTokenStore } from "./in-memory-scim-token-store";

const DAY_MS = 86400 * 1000;

// The expiry listing names the org and mails its accepted admins, so each backend makes those its own way.
export type TScimTokenStoreFixture = {
  scimTokenStore: TScimTokenStore;
  newOrg: () => Promise<string>;
  newOrgWithAdmin: () => Promise<{ orgId: string; orgName: string; adminEmail: string }>;
};

export const inMemoryScimTokenStoreFixture = async (): Promise<TScimTokenStoreFixture> => {
  const scimTokenStore = new InMemoryScimTokenStore();
  return {
    scimTokenStore,
    newOrg: async () => randomUUID(),
    newOrgWithAdmin: async () => {
      const orgId = randomUUID();
      const org = { orgId, orgName: `org-${orgId}`, adminEmail: `${orgId}@example.com` };
      scimTokenStore.addOrg(orgId, { name: org.orgName, adminEmails: [org.adminEmail] });
      return org;
    }
  };
};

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

    test("should list tokens expiring within a week, not yet notified, of orgs with an admin", async () => {
      // Setup
      const { scimTokenStore, newOrg, newOrgWithAdmin } = await setup();
      const { orgId, orgName, adminEmail } = await newOrgWithAdmin();
      const noAdminOrgId = await newOrg();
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
      await scimTokenStore.insert(
        ScimToken.create({ orgId: noAdminOrgId, description: "no admin", ttlDays: 30 }, daysAgo(27))
      );

      // Action
      const listed = await scimTokenStore.listExpiring({ limit: 100, offset: 0 });

      // Assert
      const ours = listed.filter((entry) => entry.orgId === orgId || entry.orgId === noAdminOrgId);
      expect(ours).toEqual([
        {
          id: expiring.id,
          ttlDays: 30,
          description: "expiring",
          orgId,
          createdAt: expiring.createdAt,
          orgName,
          adminEmails: [adminEmail]
        }
      ]);
      expect((await scimTokenStore.findById(notified.id))?.isExpiryNotified).toBe(true);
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
