import { randomUUID } from "node:crypto";

import { TLegacyIdentityNameStore } from "../services/dependencies";
import { InMemoryLegacyIdentityNameStore } from "./in-memory-legacy-identity-name-store";

export type TLegacyIdentityNameStoreFixture = {
  legacyIdentityNameStore: TLegacyIdentityNameStore;
  newIdentity: (name: string) => Promise<string>;
};

export const inMemoryLegacyIdentityNameStoreFixture = async (): Promise<TLegacyIdentityNameStoreFixture> => {
  const legacyIdentityNameStore = new InMemoryLegacyIdentityNameStore();
  return {
    legacyIdentityNameStore,
    newIdentity: async (name) => {
      const id = randomUUID();
      legacyIdentityNameStore.addIdentity(id, name);
      return id;
    }
  };
};

export const describeLegacyIdentityNameStoreContract = (
  name: string,
  setup: () => Promise<TLegacyIdentityNameStoreFixture>
) => {
  describe(`LegacyIdentityNameStore contract: ${name}`, () => {
    test("should return the name of an identity", async () => {
      // Setup
      const { legacyIdentityNameStore, newIdentity } = await setup();
      const identityId = await newIdentity("ci-gateway");

      // Action
      const found = await legacyIdentityNameStore.findName(identityId);

      // Assert
      expect(found).toBe("ci-gateway");
    });

    test("should return null for an unknown identity or an id that isn't a UUID", async () => {
      // Setup
      const { legacyIdentityNameStore } = await setup();

      // Action
      const missing = await legacyIdentityNameStore.findName(randomUUID());
      const notUuid = await legacyIdentityNameStore.findName("not-a-uuid");

      // Assert
      expect(missing).toBeNull();
      expect(notUuid).toBeNull();
    });
  });
};
