import { randomUUID } from "node:crypto";

import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";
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
      const expected = {
        ...config.toJSON(),
        version: expect.any(String) as string,
        createdAt: expect.any(Date) as Date,
        updatedAt: expect.any(Date) as Date
      };
      expect(inserted.toJSON()).toEqual(expected);
      expect(found?.toJSON()).toEqual(expected);
    });

    test("should update a config and return the row as stored", async () => {
      // Setup
      const { store, newIdentityId } = await setup();
      const config = await store.insert(factory.create(await newIdentityId(), policyWith(["10.0.0.0/8"])));
      factory.change(config, policyWith(["192.168.1.1"], 60));

      // Action
      const updated = await store.update(config);
      const found = await store.findByIdentityId(config.identityId);

      // Assert
      const { createdAt, updatedAt, version, ...written } = config.toJSON();
      expect(updated.toJSON()).toMatchObject(written);
      expect(updated.version).not.toBe(version);
      expect(found?.policy.toJSON()).toEqual(policyWith(["192.168.1.1"], 60).toJSON());
    });

    test("should refuse a save over a version another save moved past, and keep that save", async () => {
      // Setup
      const { store, newIdentityId } = await setup();
      const config = factory.create(await newIdentityId(), policyWith(["10.0.0.0/8"]));
      await store.insert(config);
      const first = (await store.findByIdentityId(config.identityId)) as TModel;
      const second = (await store.findByIdentityId(config.identityId)) as TModel;
      factory.change(first, policyWith(["192.168.1.1"], 60));
      await store.update(first);
      factory.change(second, policyWith(["172.16.0.1"], 90));

      // Action
      const result = store.update(second);

      // Assert
      await expect(result).rejects.toBeInstanceOf(StateConflictError);
      const found = await store.findByIdentityId(config.identityId);
      expect(found?.policy.toJSON()).toEqual(policyWith(["192.168.1.1"], 60).toJSON());
    });

    test("should save again from the config a save returned", async () => {
      // Setup
      const { store, newIdentityId } = await setup();
      const config = await store.insert(factory.create(await newIdentityId(), policyWith(["10.0.0.0/8"])));
      factory.change(config, policyWith(["192.168.1.1"], 60));
      const saved = await store.update(config);
      factory.change(saved, policyWith(["172.16.0.1"], 90));

      // Action
      await store.update(saved);

      // Assert
      const found = await store.findByIdentityId(config.identityId);
      expect(found?.policy.toJSON()).toEqual(policyWith(["172.16.0.1"], 90).toJSON());
    });

    test("should refuse a save over a config another request deleted", async () => {
      // Setup
      const { store, newIdentityId } = await setup();
      const config = await store.insert(factory.create(await newIdentityId(), policyWith(["10.0.0.0/8"])));
      const read = (await store.findByIdentityId(config.identityId)) as TModel;
      await store.deleteByIdentityId(config.identityId);
      factory.change(read, policyWith(["192.168.1.1"], 60));

      // Action
      const result = store.update(read);

      // Assert
      await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
      expect(await store.findByIdentityId(config.identityId)).toBeNull();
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
