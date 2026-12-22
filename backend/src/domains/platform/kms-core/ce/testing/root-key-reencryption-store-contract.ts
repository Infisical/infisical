import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { ROOT_KEY_REENCRYPTION_KEY, RootKeyReencryptionStore } from "../data-access/root-key-reencryption-store";
import { RootKeyReencryption } from "../models/root-key-reencryption";

const reencryption = () =>
  RootKeyReencryption.start({
    fromVersion: 1,
    toVersion: 2,
    tables: [{ table: "internal_kms", rowsAtStart: 3 }],
    now: new Date("2026-12-21T10:00:00.000Z")
  });

export const describeRootKeyReencryptionStoreContract = (
  name: string,
  setup: () => Promise<{ store: RootKeyReencryptionStore; keyStore: Pick<TDomainKeyStore, "ttl"> }>
) => {
  describe(`RootKeyReencryptionStore contract (${name})`, () => {
    test("should keep the run without expiry, so a run left for days still resumes", async () => {
      // Setup
      const { store, keyStore } = await setup();
      const saved = reencryption();

      // Action
      await store.save(saved);

      // Assert
      expect((await store.find())?.toJSON()).toEqual(saved.toJSON());
      expect(await keyStore.ttl(ROOT_KEY_REENCRYPTION_KEY)).toBe(-1);
    });

    test("should find no run before one starts", async () => {
      // Action
      const found = await (await setup()).store.find();

      // Assert
      expect(found).toBeNull();
    });

    test("should not run work while another pod holds the run", async () => {
      // Setup
      const { store } = await setup();
      const work = vi.fn(async () => "done");

      // Action
      const outer = await store.whileHoldingRunLock(() => store.whileHoldingRunLock(work));

      // Assert
      expect(outer).toEqual({ held: true, result: { held: false } });
      expect(work).not.toHaveBeenCalled();
      expect(await store.whileHoldingRunLock(work)).toEqual({ held: true, result: "done" });
    });
  });
};
