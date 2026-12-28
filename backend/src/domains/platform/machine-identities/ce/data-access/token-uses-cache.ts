import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TTokenUsesCache } from "../services/dependencies";

// Frozen: KeyStorePrefixes.IdentityTokenUsesRemaining in @app/keystore/keystore, which pods of the previous release use.
const usesRemainingKey = (identityId: string, tokenId: string) =>
  `identity-token-uses-remaining:${identityId}:${tokenId}`;

export class TokenUsesCache implements TTokenUsesCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async findRemaining({ identityId, tokenId }: { identityId: string; tokenId: string }): Promise<number | null> {
    const raw = await this.keyStore.getItem(usesRemainingKey(identityId, tokenId));
    if (raw === null) return null;
    const parsed = parseInt(raw, 10);
    return Number.isNaN(parsed) ? null : parsed;
  }

  async setRemaining({
    identityId,
    tokenId,
    usesRemaining,
    ttlSeconds
  }: {
    identityId: string;
    tokenId: string;
    usesRemaining: number;
    ttlSeconds: number;
  }): Promise<void> {
    await this.keyStore.setItemWithExpiry(usesRemainingKey(identityId, tokenId), ttlSeconds, usesRemaining);
  }

  async seedRemainingIfMissing({
    identityId,
    tokenId,
    usesRemaining,
    ttlSeconds
  }: {
    identityId: string;
    tokenId: string;
    usesRemaining: number;
    ttlSeconds: number;
  }): Promise<void> {
    await this.keyStore.setItemWithExpiryNX(usesRemainingKey(identityId, tokenId), ttlSeconds, usesRemaining);
  }

  async decrement({ identityId, tokenId }: { identityId: string; tokenId: string }): Promise<number | null> {
    return this.keyStore.decrementIfExists(usesRemainingKey(identityId, tokenId));
  }
}
