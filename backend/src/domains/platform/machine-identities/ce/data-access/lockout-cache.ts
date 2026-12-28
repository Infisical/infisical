import { RateLimitedError } from "@app/domains/lib/errors";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { logger } from "@app/lib/logger";

import { TLockoutState } from "../models/lockout-policy";
import { TLockoutCache, TLockoutLockSettings, TLockoutSelector } from "../services/dependencies";

// Frozen: KeyStorePrefixes.IdentityLockoutState / IdentityLockoutIndex / IdentityLockoutMember and
// KeyStorePrefixes.IdentityLockoutLock in @app/keystore/keystore. The braces put an identity's keys in one Redis
// Cluster slot, which the index scripts need.
const indexKey = (identityId: string) => `lockout:identity:{${identityId}}`;
const member = (authMethod: string, slug: string) => `${authMethod}:${slug}`;
const itemKey = ({ identityId, authMethod, slug }: TLockoutSelector) =>
  `lockout:identity:{${identityId}}:${authMethod}:${slug}`;
const lockKey = (selector: TLockoutSelector) => `identity-lockout-lock-${itemKey(selector)}`;

export class LockoutCache implements TLockoutCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async find(selector: TLockoutSelector): Promise<TLockoutState | undefined> {
    const raw = await this.keyStore.getItemPrimary(itemKey(selector));
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as TLockoutState;
    } catch {
      return undefined;
    }
  }

  async save(selector: TLockoutSelector, state: TLockoutState, expiryInSeconds: number): Promise<void> {
    await this.keyStore.setIndexedItemWithExpiry({
      indexKey: indexKey(selector.identityId),
      member: member(selector.authMethod, selector.slug),
      itemKey: itemKey(selector),
      value: JSON.stringify(state),
      expiryInSeconds,
      indexed: state.lockedOut
    });
  }

  // Both halves, or the index keeps reporting a lockout whose key is already gone.
  async clear(selector: TLockoutSelector): Promise<void> {
    await this.keyStore.deleteIndexedItems({
      indexKey: indexKey(selector.identityId),
      members: [member(selector.authMethod, selector.slug)],
      itemKeys: [itemKey(selector)]
    });
  }

  async clearForAuthMethod({ identityId, authMethod }: { identityId: string; authMethod: string }): Promise<number> {
    const memberPrefix = `${authMethod}:`;
    const members = await this.keyStore.sortedSetMembersPrimary(indexKey(identityId));
    const matching = members.filter((candidate) => candidate.startsWith(memberPrefix));
    if (!matching.length) return 0;

    await this.keyStore.deleteIndexedItems({
      indexKey: indexKey(identityId),
      members: matching,
      itemKeys: matching.map((candidate) =>
        itemKey({ identityId, authMethod, slug: candidate.slice(memberPrefix.length) })
      )
    });
    return matching.length;
  }

  // Runs once per row on the list endpoints; only locked methods are indexed, so the read is bounded by how many of the
  // identity's methods are locked now.
  async listLockedAuthMethods(identityId: string): Promise<string[]> {
    const members = await this.keyStore.sortedSetRangeByScore(indexKey(identityId), Date.now(), "+inf");
    const authMethods = new Set<string>();
    members.forEach((candidate) => {
      const separatorIndex = candidate.indexOf(":");
      if (separatorIndex > 0) authMethods.add(candidate.slice(0, separatorIndex));
    });
    return Array.from(authMethods);
  }

  async withLock<T>(selector: TLockoutSelector, settings: TLockoutLockSettings, work: () => Promise<T>): Promise<T> {
    let lock: Awaited<ReturnType<TDomainKeyStore["acquireLock"]>>;
    try {
      lock = await this.keyStore.acquireLock([lockKey(selector)], settings.durationMs, {
        retryCount: settings.retryCount,
        retryDelay: settings.retryDelayMs,
        retryJitter: settings.retryJitterMs
      });
    } catch {
      logger.info(
        `identity login failed to acquire lock [identityId=${selector.identityId}] [authMethod=${selector.authMethod}]`
      );
      throw new RateLimitedError({ message: "Failed to acquire lock: rate limit exceeded" });
    }
    try {
      return await work();
    } finally {
      await lock.release();
    }
  }
}
