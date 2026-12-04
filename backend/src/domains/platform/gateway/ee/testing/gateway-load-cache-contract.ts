import { randomUUID } from "node:crypto";

import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";

import { GatewayLoadCache } from "../data-access/gateway-load-cache";

export const inMemoryLoadCacheKeyStore = async (): Promise<TDomainKeyStore> => new InMemoryKeyStore();

// What the cache needs from the key store, without a clock: the claim script, reservations, reported loads and
// suspects. Each backend hands over its own key store.
export const describeGatewayLoadCacheContract = (name: string, newKeyStore: () => Promise<TDomainKeyStore>) => {
  describe(`GatewayLoadCache contract: ${name}`, () => {
    let cache: GatewayLoadCache;
    let gwA: string;
    let gwB: string;

    beforeEach(async () => {
      cache = new GatewayLoadCache(await newKeyStore());
      gwA = randomUUID();
      gwB = randomUUID();
    });

    afterEach(() => {
      cache.stop();
    });

    test("should claim the least loaded member", async () => {
      // Action
      const claimed = await cache.claimLeastLoaded([
        { id: gwA, base: 3 },
        { id: gwB, base: 1 }
      ]);

      // Assert
      expect(claimed).toBe(gwB);
    });

    test("should steer the next claim away from a member it just reserved", async () => {
      // Setup
      await cache.reserve(gwA);

      // Action
      const claimed = await cache.claimLeastLoaded([
        { id: gwA, base: 0 },
        { id: gwB, base: 0 }
      ]);

      // Assert
      expect(claimed).toBe(gwB);
    });

    test("should resolve a tie by the order given", async () => {
      // Action
      const claimed = await cache.claimLeastLoaded([
        { id: gwB, base: 0 },
        { id: gwA, base: 0 }
      ]);

      // Assert
      expect(claimed).toBe(gwB);
    });

    test("should stop piling on once concurrent claims catch the minimum up", async () => {
      // Action
      const claims = await Promise.all(
        Array.from({ length: 4 }, () =>
          cache.claimLeastLoaded([
            { id: gwB, base: 2 },
            { id: gwA, base: 0 }
          ])
        )
      );

      // Assert
      expect(claims.filter((claimed) => claimed === gwA)).toHaveLength(3);
      expect(claims.filter((claimed) => claimed === gwB)).toHaveLength(1);
    });

    test("should claim nothing when given no candidates", async () => {
      // Action
      const claimed = await cache.claimLeastLoaded([]);

      // Assert
      expect(claimed).toBeUndefined();
    });

    test("should score a reported load and leave an unreported member flagged", async () => {
      // Setup
      await cache.recordReportedLoad(gwA, 4);

      // Action
      const scores = await cache.getScores([gwA, gwB]);

      // Assert
      expect(scores.get(gwA)).toEqual({ base: 4, reported: true });
      expect(scores.get(gwB)).toEqual({ base: 0, reported: false });
    });

    test("should report only the members marked suspect", async () => {
      // Setup
      await cache.markSuspect(gwA);

      // Action
      const suspect = await cache.getSuspect([gwA, gwB]);

      // Assert
      expect(suspect).toEqual(new Set([gwA]));
    });
  });
};
