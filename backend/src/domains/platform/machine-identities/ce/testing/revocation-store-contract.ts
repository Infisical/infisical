import { randomUUID } from "node:crypto";

import { RevocationMarker } from "../models/revocation-marker";
import { TRevocationStore } from "../services/dependencies";
import { InMemoryRevocationStore } from "./in-memory-revocation-store";

export type TRevocationStoreFixture = {
  revocationStore: TRevocationStore;
};

export const inMemoryRevocationStoreFixture = async (): Promise<TRevocationStoreFixture> => ({
  revocationStore: new InMemoryRevocationStore()
});

const MAX_AGE_SECONDS = 3600;

const ids = (markers: RevocationMarker[]) => [...new Set(markers.map((marker) => marker.id))].sort();

export const describeRevocationStoreContract = (name: string, setup: () => Promise<TRevocationStoreFixture>) => {
  describe(`RevocationStore contract: ${name}`, () => {
    test("should find the per-token, identity-wide and requested scoped markers of the identity", async () => {
      // Setup
      const { revocationStore } = await setup();
      const identityId = randomUUID();
      const tokenId = randomUUID();
      const perToken = RevocationMarker.forToken({ tokenId, identityId, expiresAt: new Date(Date.now() + 60_000) });
      const identityWide = RevocationMarker.forIdentity({ identityId, maxTokenAgeSeconds: MAX_AGE_SECONDS });
      const requested = RevocationMarker.forScope({
        identityId,
        scope: "aws-auth",
        maxTokenAgeSeconds: MAX_AGE_SECONDS
      });
      const unrequested = RevocationMarker.forScope({
        identityId,
        scope: "gcp-auth",
        maxTokenAgeSeconds: MAX_AGE_SECONDS
      });
      const otherToken = RevocationMarker.forToken({
        tokenId: randomUUID(),
        identityId,
        expiresAt: new Date(Date.now() + 60_000)
      });
      await Promise.all(
        [perToken, identityWide, requested, unrequested, otherToken].map((marker) => revocationStore.insert(marker))
      );

      // Action
      const found = await revocationStore.findActiveForToken({ tokenId, identityId, scopes: ["aws-auth"] });

      // Assert
      expect(ids(found)).toEqual([perToken.id, identityWide.id, requested.id].sort());
      expect(found.find((marker) => marker.id === requested.id)?.toJSON()).toEqual({
        ...requested.toJSON(),
        createdAt: expect.any(Date) as Date,
        updatedAt: expect.any(Date) as Date
      });
    });

    test("should skip expired markers and other identities' markers", async () => {
      // Setup
      const { revocationStore } = await setup();
      const identityId = randomUUID();
      const tokenId = randomUUID();
      await revocationStore.insert(
        RevocationMarker.forToken({ tokenId, identityId, expiresAt: new Date(Date.now() - 60_000) })
      );
      await revocationStore.insert(
        RevocationMarker.forScope({ identityId: randomUUID(), scope: "aws-auth", maxTokenAgeSeconds: MAX_AGE_SECONDS })
      );

      // Action
      const found = await revocationStore.findActiveForToken({ tokenId, identityId, scopes: ["aws-auth"] });

      // Assert
      expect(found).toEqual([]);
    });

    test("should move an identity-wide revocation forward when it is inserted again", async () => {
      // Setup
      const { revocationStore } = await setup();
      const identityId = randomUUID();
      await revocationStore.insert(
        RevocationMarker.forIdentity({ identityId, maxTokenAgeSeconds: MAX_AGE_SECONDS }, new Date(Date.now() - 10_000))
      );
      const later = RevocationMarker.forIdentity({ identityId, maxTokenAgeSeconds: MAX_AGE_SECONDS });

      // Action
      await revocationStore.insert(later);

      // Assert
      const found = await revocationStore.findActiveForToken({ tokenId: randomUUID(), identityId, scopes: [] });
      expect(found).toHaveLength(1);
      expect(found[0].revokedAt?.getTime()).toBe(later.revokedAt?.getTime());
      expect(found[0].expiresAt.getTime()).toBe(later.expiresAt.getTime());
    });

    test("should delete only the identity's markers of the scope", async () => {
      // Setup
      const { revocationStore } = await setup();
      const identityId = randomUUID();
      const orgId = randomUUID();
      const removed = RevocationMarker.forScope({ identityId, scope: orgId, maxTokenAgeSeconds: MAX_AGE_SECONDS });
      const kept = RevocationMarker.forScope({ identityId, scope: "aws-auth", maxTokenAgeSeconds: MAX_AGE_SECONDS });
      const otherIdentity = RevocationMarker.forScope({
        identityId: randomUUID(),
        scope: orgId,
        maxTokenAgeSeconds: MAX_AGE_SECONDS
      });
      await Promise.all([removed, kept, otherIdentity].map((marker) => revocationStore.insert(marker)));

      // Action
      await revocationStore.deleteByScope({ identityId, scope: orgId });

      // Assert
      const found = await revocationStore.findActiveForToken({
        tokenId: randomUUID(),
        identityId,
        scopes: [orgId, "aws-auth"]
      });
      expect(ids(found)).toEqual([kept.id]);
      const other = await revocationStore.findActiveForToken({
        tokenId: randomUUID(),
        identityId: otherIdentity.identityId,
        scopes: [orgId]
      });
      expect(ids(other)).toEqual([otherIdentity.id]);
    });

    test("should delete expired markers in batches and keep live ones", async () => {
      // Setup
      const { revocationStore } = await setup();
      const identityId = randomUUID();
      const live = RevocationMarker.forScope({ identityId, scope: "aws-auth", maxTokenAgeSeconds: MAX_AGE_SECONDS });
      const expired = [randomUUID(), randomUUID()].map((tokenId) =>
        RevocationMarker.forToken({ tokenId, identityId, expiresAt: new Date(Date.now() - 60_000) })
      );
      await Promise.all([live, ...expired].map((marker) => revocationStore.insert(marker)));

      // Action
      const deleted = await revocationStore.deleteExpiredBatch(10_000);
      const deletedAgain = await revocationStore.deleteExpiredBatch(10_000);

      // Assert
      expect(deleted).toBeGreaterThanOrEqual(2);
      expect(deletedAgain).toBe(0);
      const found = await revocationStore.findActiveForToken({
        tokenId: randomUUID(),
        identityId,
        scopes: ["aws-auth"]
      });
      expect(ids(found)).toEqual([live.id]);
    });
  });
};
