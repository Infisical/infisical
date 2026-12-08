import { randomUUID } from "node:crypto";

import { extractIPDetails } from "@app/lib/ip";

import { AccessTokenPolicy } from "../models/access-token-policy";
import { TAuthMethodConfig } from "../models/auth-method-config";
import { TAuthMethodStore } from "../services/dependencies";

export type TAuthMethodStoreFixture<TModel extends TAuthMethodConfig> = {
  store: TAuthMethodStore<TModel>;
  // A config row needs an identity to point at.
  newIdentityId: () => Promise<string>;
};

// How a method builds a config and changes one, so the shared cases run against its own model.
export type TAuthMethodModelFactory<TModel extends TAuthMethodConfig> = {
  create: (identityId: string, policy: AccessTokenPolicy) => TModel;
  change: (model: TModel, policy: AccessTokenPolicy) => void;
};

export const inMemoryIdentityId = async () => randomUUID();

const policyWith = (trustedIps: string[], accessTokenTTL = 3600) =>
  AccessTokenPolicy.create({
    accessTokenTTL,
    accessTokenMaxTTL: 7200,
    accessTokenNumUsesLimit: 3,
    accessTokenPeriod: 0,
    accessTokenTrustedIps: trustedIps.map((ip) => extractIPDetails(ip))
  });

// Every auth method store passes these; a method's own lookups get their own cases.
export const describeAuthMethodStoreContract = <TModel extends TAuthMethodConfig>(
  name: string,
  setup: () => Promise<TAuthMethodStoreFixture<TModel>>,
  factory: TAuthMethodModelFactory<TModel>
) => {
  describe(`${name}`, () => {
    test("should insert a config and find it by identity", async () => {
      // Setup
      const { store, newIdentityId } = await setup();
      const config = factory.create(await newIdentityId(), policyWith(["10.0.0.0/8"]));

      // Action
      const inserted = await store.insert(config);
      const found = await store.findByIdentityId(config.identityId);

      // Assert
      const expected = { ...config.toJSON(), createdAt: expect.any(Date) as Date, updatedAt: expect.any(Date) as Date };
      expect(inserted.toJSON()).toEqual(expected);
      expect(found?.toJSON()).toEqual(expected);
    });

    test("should update a config and return the row as stored", async () => {
      // Setup
      const { store, newIdentityId } = await setup();
      const config = factory.create(await newIdentityId(), policyWith(["10.0.0.0/8"]));
      await store.insert(config);
      factory.change(config, policyWith(["192.168.1.1"], 60));

      // Action
      const updated = await store.update(config);
      const found = await store.findByIdentityId(config.identityId);

      // Assert
      const { createdAt, updatedAt, ...written } = config.toJSON();
      expect(updated.toJSON()).toMatchObject(written);
      expect(found?.policy.toJSON()).toEqual(policyWith(["192.168.1.1"], 60).toJSON());
    });

    test("should keep a column another update saved after this one read the config", async () => {
      // Setup
      const { store, newIdentityId } = await setup();
      const config = factory.create(await newIdentityId(), policyWith(["10.0.0.0/8"]));
      await store.insert(config);
      const shortening = (await store.findByIdentityId(config.identityId)) as TModel;
      const narrowing = (await store.findByIdentityId(config.identityId)) as TModel;
      factory.change(narrowing, policyWith(["192.168.1.1"]));
      await store.update(narrowing);
      factory.change(shortening, policyWith(["10.0.0.0/8"], 60));

      // Action
      const updated = await store.update(shortening);

      // Assert
      expect(updated.policy.toJSON()).toEqual(policyWith(["192.168.1.1"], 60).toJSON());
    });

    test("should leave the row alone when nothing was set", async () => {
      // Setup
      const { store, newIdentityId } = await setup();
      const config = factory.create(await newIdentityId(), policyWith(["10.0.0.0/8"]));
      const inserted = await store.insert(config);
      const unchanged = (await store.findByIdentityId(config.identityId)) as TModel;

      // Action
      const updated = await store.update(unchanged);

      // Assert
      expect(updated.toJSON()).toEqual(inserted.toJSON());
    });

    test("should delete the identity's config and return it once", async () => {
      // Setup
      const { store, newIdentityId } = await setup();
      const config = factory.create(await newIdentityId(), policyWith([]));
      const other = factory.create(await newIdentityId(), policyWith([]));
      await store.insert(config);
      await store.insert(other);

      // Action
      const deleted = await store.deleteByIdentityId(config.identityId);
      const again = await store.deleteByIdentityId(config.identityId);

      // Assert
      expect(deleted?.id).toBe(config.id);
      expect(again).toBeNull();
      expect(await store.findByIdentityId(config.identityId)).toBeNull();
      expect(await store.findByIdentityId(other.identityId)).not.toBeNull();
    });

    test("should read the trusted IPs of the identity's config, null without one", async () => {
      // Setup
      const { store, newIdentityId } = await setup();
      const config = factory.create(await newIdentityId(), policyWith(["10.0.0.0/8", "2001:db8::/32"]));
      await store.insert(config);

      // Action
      const found = await Promise.all([
        store.findTrustedIps(config.identityId),
        store.findTrustedIps(await newIdentityId()),
        store.findTrustedIps("not-a-uuid")
      ]);

      // Assert
      expect(found).toEqual([[extractIPDetails("10.0.0.0/8"), extractIPDetails("2001:db8::/32")], null, null]);
    });
  });
};
