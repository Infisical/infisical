import { randomUUID } from "node:crypto";

import { DatabaseError } from "@app/lib/errors";

import { INSTANCE_RELAY_CA_ID, InstanceRelayCa, OrgRelayCa } from "../models/relay-ca";
import { TRelayCaStore } from "../services/dependencies";
import { InMemoryRelayCaStore } from "./in-memory-relay-ca-store";
import { instanceRelayCaKeys, orgRelayCaKeys } from "./relay-ca-fixture";

export type TRelayCaStoreFixture = {
  // Starts with no instance CA: the instance row is instance-wide, so a Postgres fixture clears it.
  relayCaStore: TRelayCaStore;
  newOrg: () => Promise<string>;
};

export const inMemoryRelayCaStoreFixture = async (): Promise<TRelayCaStoreFixture> => ({
  relayCaStore: new InMemoryRelayCaStore(),
  newOrg: async () => randomUUID()
});

const timestampsAny = { createdAt: expect.any(Date) as Date, updatedAt: expect.any(Date) as Date };

export const describeRelayCaStoreContract = (name: string, setup: () => Promise<TRelayCaStoreFixture>) => {
  describe(`RelayCaStore contract: ${name}`, () => {
    test("should find no instance CA before one is inserted", async () => {
      // Setup
      const { relayCaStore } = await setup();

      // Action
      const found = await relayCaStore.findInstance();

      // Assert
      expect(found).toBeNull();
    });

    test("should insert the instance CA and read every key back", async () => {
      // Setup
      const { relayCaStore } = await setup();
      const ca = InstanceRelayCa.create(instanceRelayCaKeys());

      // Action
      await relayCaStore.insertInstance(ca);
      const found = await relayCaStore.findInstance();

      // Assert
      expect(found?.toJSON()).toEqual({ ...ca.toJSON(), ...timestampsAny });
      expect(found?.id).toBe(INSTANCE_RELAY_CA_ID);
    });

    test("should refuse a second instance CA and keep the first", async () => {
      // Setup
      const { relayCaStore } = await setup();
      const first = InstanceRelayCa.create(instanceRelayCaKeys());
      await relayCaStore.insertInstance(first);

      // Action
      const result = relayCaStore.insertInstance(InstanceRelayCa.create(instanceRelayCaKeys()));

      // Assert
      await expect(result).rejects.toThrow(DatabaseError);
      expect((await relayCaStore.findInstance())?.toJSON()).toEqual({ ...first.toJSON(), ...timestampsAny });
    });

    test("should insert an org CA and find it only for that org", async () => {
      // Setup
      const { relayCaStore, newOrg } = await setup();
      const orgId = await newOrg();
      const ca = OrgRelayCa.create({ ...orgRelayCaKeys(), orgId });

      // Action
      await relayCaStore.insertOrg(ca);
      const found = await relayCaStore.findByOrg(orgId);
      const other = await relayCaStore.findByOrg(await newOrg());
      const notUuid = await relayCaStore.findByOrg("not-a-uuid");

      // Assert
      expect(found?.toJSON()).toEqual({ ...ca.toJSON(), ...timestampsAny });
      expect([other, notUuid]).toEqual([null, null]);
    });

    test("should refuse a second CA for the same org and keep the first", async () => {
      // Setup
      const { relayCaStore, newOrg } = await setup();
      const orgId = await newOrg();
      const first = OrgRelayCa.create({ ...orgRelayCaKeys(), orgId });
      await relayCaStore.insertOrg(first);

      // Action
      const result = relayCaStore.insertOrg(OrgRelayCa.create({ ...orgRelayCaKeys(), orgId }));

      // Assert
      await expect(result).rejects.toThrow(DatabaseError);
      expect((await relayCaStore.findByOrg(orgId))?.id).toBe(first.id);
    });
  });
};
