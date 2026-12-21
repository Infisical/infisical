import { crypto } from "@app/lib/crypto/cryptography";

import { ClientSecret } from "../models/client-secret";
import { TClientSecretStore } from "../services/dependencies";

export type TClientSecretStoreFixture = {
  clientSecretStore: TClientSecretStore;
  // A client secret belongs to a Universal Auth config.
  newUniversalAuthId: () => Promise<string>;
  // Moves a stored secret's creation back, to expire it.
  backdate: (clientSecretId: string, createdAt: Date) => Promise<void>;
};

const generate = async (
  universalAuthId: string,
  {
    description = "ci",
    numUsesLimit = 0,
    ttlSeconds = 0
  }: { description?: string; numUsesLimit?: number; ttlSeconds?: number } = {}
) => ClientSecret.generate({ universalAuthId, description, numUsesLimit, ttlSeconds, saltRounds: 4 });

export const describeClientSecretStoreContract = (name: string, setup: () => Promise<TClientSecretStoreFixture>) => {
  describe(`ClientSecretStore contract: ${name}`, () => {
    beforeAll(async () => {
      await crypto.initialize(async () => null);
    });

    test("should insert a secret and find it only under its own Universal Auth config", async () => {
      // Setup
      const { clientSecretStore, newUniversalAuthId } = await setup();
      const universalAuthId = await newUniversalAuthId();
      const { clientSecret, secret } = await generate(universalAuthId);

      // Action
      const inserted = await clientSecretStore.insert(clientSecret);
      const found = await clientSecretStore.findById({ id: clientSecret.id, universalAuthId });
      const elsewhere = await clientSecretStore.findById({
        id: clientSecret.id,
        universalAuthId: await newUniversalAuthId()
      });

      // Assert
      expect(inserted.toJSON()).toEqual({
        ...clientSecret.toJSON(),
        createdAt: expect.any(Date) as Date,
        updatedAt: expect.any(Date) as Date
      });
      expect(await found?.matches(secret)).toBe(true);
      expect(elsewhere).toBeNull();
    });

    test("should list the config's unrevoked secrets, narrowed by prefix", async () => {
      // Setup
      const { clientSecretStore, newUniversalAuthId } = await setup();
      const universalAuthId = await newUniversalAuthId();
      const [first, second, revoked] = await Promise.all([
        generate(universalAuthId),
        generate(universalAuthId),
        generate(universalAuthId)
      ]);
      revoked.clientSecret.revoke();
      await Promise.all([first, second, revoked].map(({ clientSecret }) => clientSecretStore.insert(clientSecret)));

      // Action
      const all = await clientSecretStore.listActive({ universalAuthId });
      const byPrefix = await clientSecretStore.listActive({
        universalAuthId,
        prefix: ClientSecret.prefixOf(first.secret)
      });

      // Assert
      expect(all.map((secret) => secret.id).sort()).toEqual([first.clientSecret.id, second.clientSecret.id].sort());
      expect(byPrefix.map((secret) => secret.id)).toContain(first.clientSecret.id);
      expect(byPrefix.map((secret) => secret.id)).not.toContain(revoked.clientSecret.id);
    });

    test("should write the revoked flag and count uses", async () => {
      // Setup
      const { clientSecretStore, newUniversalAuthId } = await setup();
      const universalAuthId = await newUniversalAuthId();
      const { clientSecret } = await generate(universalAuthId, { numUsesLimit: 5 });
      await clientSecretStore.insert(clientSecret);

      // Action
      await clientSecretStore.recordUse(clientSecret.id);
      await clientSecretStore.recordUse(clientSecret.id);
      clientSecret.revoke();
      const updated = await clientSecretStore.update(clientSecret);

      // Assert
      expect(updated?.toJSON()).toMatchObject({ isClientSecretRevoked: true, clientSecretNumUses: 2 });
      expect(updated?.toJSON().clientSecretLastUsedAt).toBeInstanceOf(Date);
    });

    test("should delete revoked, used up and expired secrets and keep live ones", async () => {
      // Setup
      const { clientSecretStore, newUniversalAuthId, backdate } = await setup();
      const universalAuthId = await newUniversalAuthId();
      const [live, revoked, usedUp, expired] = await Promise.all([
        generate(universalAuthId, { ttlSeconds: 3600 }),
        generate(universalAuthId),
        generate(universalAuthId, { numUsesLimit: 1 }),
        generate(universalAuthId, { ttlSeconds: 60 })
      ]);
      revoked.clientSecret.revoke();
      await Promise.all(
        [live, revoked, usedUp, expired].map(({ clientSecret }) => clientSecretStore.insert(clientSecret))
      );
      await clientSecretStore.recordUse(usedUp.clientSecret.id);
      await backdate(expired.clientSecret.id, new Date(Date.now() - 120_000));

      // Action
      const deleted = await clientSecretStore.deleteExpiredBatch(10_000);

      // Assert
      expect(deleted).toBeGreaterThanOrEqual(3);
      const remaining = await Promise.all(
        [live, revoked, usedUp, expired].map(({ clientSecret }) =>
          clientSecretStore.findById({ id: clientSecret.id, universalAuthId })
        )
      );
      expect(remaining.map(Boolean)).toEqual([true, false, false, false]);
    });

    test("should count only secrets that are not revoked, used up or expired", async () => {
      // Setup
      const { clientSecretStore, newUniversalAuthId, backdate } = await setup();
      const universalAuthId = await newUniversalAuthId();
      const [live, revoked, usedUp, expired] = await Promise.all([
        generate(universalAuthId, { ttlSeconds: 3600, numUsesLimit: 2 }),
        generate(universalAuthId),
        generate(universalAuthId, { numUsesLimit: 1 }),
        generate(universalAuthId, { ttlSeconds: 60 })
      ]);
      revoked.clientSecret.revoke();
      await Promise.all(
        [live, revoked, usedUp, expired].map(({ clientSecret }) => clientSecretStore.insert(clientSecret))
      );
      await clientSecretStore.recordUse(live.clientSecret.id);
      await clientSecretStore.recordUse(usedUp.clientSecret.id);
      await backdate(expired.clientSecret.id, new Date(Date.now() - 120_000));

      // Action
      const count = await clientSecretStore.countLive({ universalAuthId });

      // Assert
      expect(count).toBe(1);
    });
  });
};
