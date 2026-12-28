import { DatabaseError } from "@app/lib/errors";

import { InstanceRelayCa } from "../models/instance-relay-ca";
import { TInstanceRelayCaStore } from "../services/dependencies";
import { InMemoryInstanceRelayCaStore } from "./in-memory-instance-relay-ca-store";
import { instanceRelayCaKeys } from "./relay-ca-fixture";

export type TInstanceRelayCaStoreFixture = {
  // Starts with no instance CA: the instance row is instance-wide, so a Postgres fixture clears it.
  instanceRelayCaStore: TInstanceRelayCaStore;
};

export const inMemoryInstanceRelayCaStoreFixture = async (): Promise<TInstanceRelayCaStoreFixture> => ({
  instanceRelayCaStore: new InMemoryInstanceRelayCaStore()
});

const timestampsAny = { createdAt: expect.any(Date) as Date, updatedAt: expect.any(Date) as Date };

export const describeInstanceRelayCaStoreContract = (
  name: string,
  setup: () => Promise<TInstanceRelayCaStoreFixture>
) => {
  describe(`InstanceRelayCaStore contract: ${name}`, () => {
    test("should find no instance CA before one is inserted", async () => {
      // Setup
      const { instanceRelayCaStore } = await setup();

      // Action
      const found = await instanceRelayCaStore.find();

      // Assert
      expect(found).toBeNull();
    });

    test("should insert the instance CA and read every key back", async () => {
      // Setup
      const { instanceRelayCaStore } = await setup();
      const ca = InstanceRelayCa.create(instanceRelayCaKeys());

      // Action
      await instanceRelayCaStore.insert(ca);
      const found = await instanceRelayCaStore.find();

      // Assert
      expect(found?.toJSON()).toEqual({ ...ca.toJSON(), ...timestampsAny });
      expect(found?.id).toBe(InstanceRelayCa.ID);
    });

    test("should refuse a second instance CA and keep the first", async () => {
      // Setup
      const { instanceRelayCaStore } = await setup();
      const first = InstanceRelayCa.create(instanceRelayCaKeys());
      await instanceRelayCaStore.insert(first);

      // Action
      const result = instanceRelayCaStore.insert(InstanceRelayCa.create(instanceRelayCaKeys()));

      // Assert
      await expect(result).rejects.toThrow(DatabaseError);
      expect((await instanceRelayCaStore.find())?.toJSON()).toEqual({ ...first.toJSON(), ...timestampsAny });
    });
  });
};
