import { randomUUID } from "node:crypto";

import { DatabaseError } from "@app/lib/errors";

import { OrgRelayCa } from "../models/org-relay-ca";
import { TOrgRelayCaStore } from "../services/dependencies";
import { InMemoryOrgRelayCaStore } from "./in-memory-org-relay-ca-store";
import { orgRelayCaKeys } from "./relay-ca-fixture";

export type TOrgRelayCaStoreFixture = {
  orgRelayCaStore: TOrgRelayCaStore;
  newOrg: () => Promise<string>;
};

export const inMemoryOrgRelayCaStoreFixture = async (): Promise<TOrgRelayCaStoreFixture> => ({
  orgRelayCaStore: new InMemoryOrgRelayCaStore(),
  newOrg: async () => randomUUID()
});

const timestampsAny = { createdAt: expect.any(Date) as Date, updatedAt: expect.any(Date) as Date };

export const describeOrgRelayCaStoreContract = (name: string, setup: () => Promise<TOrgRelayCaStoreFixture>) => {
  describe(`OrgRelayCaStore contract: ${name}`, () => {
    test("should insert an org CA and find it only for that org", async () => {
      // Setup
      const { orgRelayCaStore, newOrg } = await setup();
      const orgId = await newOrg();
      const ca = OrgRelayCa.create({ ...orgRelayCaKeys(), orgId });

      // Action
      await orgRelayCaStore.insert(ca);
      const found = await orgRelayCaStore.findByOrg(orgId);
      const other = await orgRelayCaStore.findByOrg(await newOrg());
      const notUuid = await orgRelayCaStore.findByOrg("not-a-uuid");

      // Assert
      expect(found?.toJSON()).toEqual({ ...ca.toJSON(), ...timestampsAny });
      expect([other, notUuid]).toEqual([null, null]);
    });

    test("should refuse a second CA for the same org and keep the first", async () => {
      // Setup
      const { orgRelayCaStore, newOrg } = await setup();
      const orgId = await newOrg();
      const first = OrgRelayCa.create({ ...orgRelayCaKeys(), orgId });
      await orgRelayCaStore.insert(first);

      // Action
      const result = orgRelayCaStore.insert(OrgRelayCa.create({ ...orgRelayCaKeys(), orgId }));

      // Assert
      await expect(result).rejects.toThrow(DatabaseError);
      expect((await orgRelayCaStore.findByOrg(orgId))?.id).toBe(first.id);
    });
  });
};
