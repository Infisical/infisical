import { randomUUID } from "node:crypto";

import { ReadFrom } from "@app/domains/lib/data-access";

import { ScimEvent, ScimEventType } from "../models/scim-event";
import { TScimEventStore } from "../services/dependencies";
import { InMemoryScimEventStore } from "./in-memory-scim-event-store";

// An event hangs off an org, so each backend creates its own.
export type TScimEventStoreFixture = { scimEventStore: TScimEventStore; newOrg: () => Promise<string> };

export const inMemoryScimEventStoreFixture = async (): Promise<TScimEventStoreFixture> => ({
  scimEventStore: new InMemoryScimEventStore(),
  newOrg: async () => randomUUID()
});

export const describeScimEventStoreContract = (name: string, setup: () => Promise<TScimEventStoreFixture>) => {
  describe(`ScimEventStore contract: ${name}`, () => {
    test("should record an event with the store's timestamp and list an org's newest first", async () => {
      // Setup
      const { scimEventStore, newOrg } = await setup();
      const [orgId, otherOrgId] = await Promise.all([newOrg(), newOrg()]);
      const before = new Date(Date.now() - 60 * 1000);
      const first = await scimEventStore.insert(
        ScimEvent.create({ orgId, eventType: ScimEventType.CREATE_USER, event: { email: "a@example.com" } })
      );
      const second = await scimEventStore.insert(
        ScimEvent.create({ orgId, eventType: ScimEventType.LIST_GROUPS, event: { numberOfGroups: 2 } })
      );
      await scimEventStore.insert(
        ScimEvent.create({ orgId: otherOrgId, eventType: ScimEventType.GET_USER, event: {} })
      );

      // Action
      const listed = await scimEventStore.listSince(
        { orgId, since: before, limit: 10, offset: 0 },
        { readFrom: ReadFrom.Primary }
      );

      // Assert
      expect(listed.map((event) => event.id).sort()).toEqual([first.id, second.id].sort());
      expect(listed[0].createdAt.getTime()).toBeGreaterThanOrEqual(listed[1].createdAt.getTime());
      expect(listed.find((event) => event.id === first.id)?.toJSON()).toMatchObject({
        eventType: ScimEventType.CREATE_USER,
        event: { email: "a@example.com" }
      });
      expect(first.createdAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    });

    test("should leave out events before `since` and page the rest", async () => {
      // Setup
      const { scimEventStore, newOrg } = await setup();
      const orgId = await newOrg();
      await scimEventStore.insert(ScimEvent.create({ orgId, eventType: ScimEventType.GET_USER, event: {} }));
      await scimEventStore.insert(ScimEvent.create({ orgId, eventType: ScimEventType.GET_USER, event: {} }));

      // Action
      const future = await scimEventStore.listSince(
        {
          orgId,
          since: new Date(Date.now() + 60 * 1000),
          limit: 10,
          offset: 0
        },
        { readFrom: ReadFrom.Primary }
      );
      const page = await scimEventStore.listSince(
        { orgId, since: new Date(0), limit: 1, offset: 1 },
        { readFrom: ReadFrom.Primary }
      );

      // Assert
      expect(future).toEqual([]);
      expect(page).toHaveLength(1);
    });
  });
};
