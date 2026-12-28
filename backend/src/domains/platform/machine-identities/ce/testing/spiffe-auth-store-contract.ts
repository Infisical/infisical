import { StateConflictError } from "@app/domains/lib/errors";

import { AccessTokenPolicy } from "../models/access-token-policy";
import { SpiffeAuth } from "../models/spiffe-auth";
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

      test("should refuse an edit read before a refresh, since the refresh writes the row", async () => {
        // Setup
        const { store, newIdentityId } = await setup();
        const stored = await store.insert(spiffeAuthFactory.create(await newIdentityId(), POLICY));
        const edit = (await store.findByIdentityId(stored.identityId)) as SpiffeAuth;
        const refreshedAt = new Date("2026-06-01T00:00:00.000Z");
        await store.updateCachedBundle({
          id: stored.id,
          encryptedCachedBundleJwks: Buffer.from("refreshed-bundle"),
          cachedBundleLastRefreshedAt: refreshedAt
        });
        edit.update({ allowedSpiffeIds: "spiffe://example.org/ns/*/sa/worker" }, POLICY);

        // Action
        const result = store.update(edit);

        // Assert
        await expect(result).rejects.toBeInstanceOf(StateConflictError);
        const found = await store.findByIdentityId(stored.identityId);
        expect(found?.encryptedCachedBundleJwks).toEqual(Buffer.from("refreshed-bundle"));
        expect(found?.toJSON()).toMatchObject({
          cachedBundleLastRefreshedAt: refreshedAt,
          allowedSpiffeIds: "spiffe://example.org/ns/*/sa/api"
        });
      });
    });
  });
};
