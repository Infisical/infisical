import { AccessTokenPolicy } from "../models/access-token-policy";
import { TSpiffeAuthStore } from "../services/dependencies";
import { spiffeAuthFactory } from "./federated-auth-method-factories";

export type TSpiffeAuthStoreFixture = {
  store: TSpiffeAuthStore;
  newIdentityId: () => Promise<string>;
};

const POLICY = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

// What the SPIFFE store adds to the auth method contract, run against Postgres and the in-memory store alike.
export const describeSpiffeAuthStoreContract = (name: string, setup: () => Promise<TSpiffeAuthStoreFixture>) => {
  describe(name, () => {
    describe("SpiffeAuthStore.updateCachedBundle", () => {
      test("should store the fetched bundle and its time, leaving the rest of the config as it was", async () => {
        // Setup
        const { store, newIdentityId } = await setup();
        const stored = await store.insert(spiffeAuthFactory.create(await newIdentityId(), POLICY));
        const refreshedAt = new Date("2026-06-01T00:00:00.000Z");

        // Action
        await store.updateCachedBundle({
          id: stored.id,
          encryptedCachedBundleJwks: Buffer.from("cached-bundle"),
          cachedBundleLastRefreshedAt: refreshedAt
        });

        // Assert
        const found = await store.findByIdentityId(stored.identityId);
        expect(found?.encryptedCachedBundleJwks).toEqual(Buffer.from("cached-bundle"));
        expect(found?.toJSON()).toMatchObject({
          cachedBundleLastRefreshedAt: refreshedAt,
          bundleEndpointUrl: "https://spire.example.org/bundle",
          allowedSpiffeIds: "spiffe://example.org/ns/*/sa/api"
        });
      });
    });
  });
};
