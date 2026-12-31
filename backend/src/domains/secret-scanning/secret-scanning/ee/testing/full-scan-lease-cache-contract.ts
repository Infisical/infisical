import { randomUUID } from "node:crypto";

import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";

import { FullScanLeaseCache } from "../data-access/full-scan-lease-cache";

export const inMemoryLeaseKeyStore = async (): Promise<TDomainKeyStore> => new InMemoryKeyStore();

// Needs getConfig mocked, since the lease lasts as long as a scan may take.
export const describeFullScanLeaseCacheContract = (name: string, newKeyStore: () => Promise<TDomainKeyStore>) => {
  describe(`FullScanLeaseCache contract: ${name}`, () => {
    const setupLease = async () => {
      const keyStore = await newKeyStore();
      const resourceId = randomUUID();
      return { keyStore, cache: new FullScanLeaseCache(keyStore), resourceId, scanId: randomUUID() };
    };

    test("should let the scan that holds a lease acquire it again and refuse every other", async () => {
      // Setup
      const { cache, resourceId, scanId } = await setupLease();

      // Action
      const acquired = [
        await cache.acquire({ resourceId, scanId }),
        await cache.acquire({ resourceId, scanId: randomUUID() }),
        await cache.acquire({ resourceId, scanId })
      ];

      // Assert
      expect(acquired).toEqual([true, false, true]);
    });

    test("should give one of several scans asking at once the lease", async () => {
      // Setup
      const { cache, resourceId } = await setupLease();

      // Action
      const acquired = await Promise.all(
        Array.from({ length: 5 }, () => cache.acquire({ resourceId, scanId: randomUUID() }))
      );

      // Assert
      expect(acquired.filter(Boolean)).toHaveLength(1);
    });

    test("should free a released lease, but leave one another scan holds", async () => {
      // Setup
      const { cache, resourceId, scanId } = await setupLease();
      const nextScanId = randomUUID();
      await cache.acquire({ resourceId, scanId });
      await cache.release({ resourceId, scanId: nextScanId });

      // Action
      const whileHeld = await cache.acquire({ resourceId, scanId: nextScanId });
      await cache.release({ resourceId, scanId });
      const afterRelease = await cache.acquire({ resourceId, scanId: nextScanId });

      // Assert
      expect([whileHeld, afterRelease]).toEqual([false, true]);
    });

    test("should hold the scan's ID under the key the previous release reads", async () => {
      // Setup
      const { keyStore, cache, resourceId, scanId } = await setupLease();

      // Action
      await cache.acquire({ resourceId, scanId });

      // Assert
      const held = await keyStore.getItemPrimary(`secret-scanning-v2-full-scan-lease-${resourceId}`);
      expect(held).toBe(scanId);
    });
  });
};
