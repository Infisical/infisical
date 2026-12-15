import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import { TProjectTemplateMemberLookupStore } from "../services/dependencies";

export type TProjectTemplateMemberLookupStoreFixture = {
  store: TProjectTemplateMemberLookupStore;
  newOrg: () => Promise<string>;
  // Each returns the id of what it added.
  addOrgUser: (orgId: string, username: string) => Promise<string>;
  addOrgGroup: (orgId: string, slug: string) => Promise<string>;
  addOrgIdentity: (orgId: string, name: string) => Promise<string>;
};

// Usernames are unique across the instance, so each test names its own users.
const uniqueName = (name: string) => `${randomUUID().slice(0, 8)}-${name}`;

export const projectTemplateMemberLookupStoreContract = (
  name: string,
  makeFixture: () => Promise<TProjectTemplateMemberLookupStoreFixture>
) => {
  describe(`${name} (TProjectTemplateMemberLookupStore contract)`, () => {
    test("should find the org's own users by username in any case and by id", async () => {
      // Setup
      const { store, newOrg, addOrgUser } = await makeFixture();
      const orgId = await newOrg();
      const ada = uniqueName("ada@example.com");
      const eve = uniqueName("eve@example.com");
      const adaId = await addOrgUser(orgId, ada);
      const eveId = await addOrgUser(await newOrg(), eve);

      // Action
      const byUsername = await store.findOrgUsersByUsernames({ orgId, usernames: [ada.toUpperCase(), eve] });
      const byId = await store.findOrgUsersByIds({ orgId, userIds: [adaId, eveId] });

      // Assert
      expect(byUsername).toEqual([{ userId: adaId, username: ada }]);
      expect(byId).toEqual([{ userId: adaId, username: ada }]);
    });

    test("should find the org's own groups by slug and by id, and its own identities by id", async () => {
      // Setup
      const { store, newOrg, addOrgGroup, addOrgIdentity } = await makeFixture();
      const orgId = await newOrg();
      const otherOrgId = await newOrg();
      const groupId = await addOrgGroup(orgId, "devs");
      const otherGroupId = await addOrgGroup(otherOrgId, "ops");
      const identityId = await addOrgIdentity(orgId, "ci-bot");
      const otherIdentityId = await addOrgIdentity(otherOrgId, "ci-bot");

      // Action
      const bySlug = await store.findOrgGroupsBySlugs({ orgId, slugs: ["devs", "ops"] });
      const byId = await store.findOrgGroupsByIds({ orgId, groupIds: [groupId, otherGroupId] });
      const identities = await store.findOrgIdentitiesByIds({ orgId, identityIds: [identityId, otherIdentityId] });

      // Assert
      expect(bySlug).toEqual([{ groupId, slug: "devs" }]);
      expect(byId).toEqual([{ groupId, slug: "devs" }]);
      expect(identities).toEqual([{ identityId, name: "ci-bot" }]);
    });
  });
};
