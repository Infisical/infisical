import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TConnectionJobSlotCache } from "../services/dependencies";

const PER_HOST_LIMIT = 3;
const PER_CONNECTION_LIMIT = 15;
const TTL_SECONDS = 15 * 60;

// Same keys as KeyStorePrefixes.AppConnectionConcurrentJobs: pods of the previous release count on them during a
// rolling deploy. Not imported, since ce/ takes @app/keystore/keystore only as a type.
const slotKey = (connectionId: string, targetHost?: string) =>
  `app-connection-concurrency-${connectionId}${targetHost ? `-${targetHost.toLowerCase()}` : ""}`;

/**
 * Caps how many jobs run against one connection at once. With a target host, the cap applies per host and a higher
 * one across all the hosts the connection reaches. Only a claimed or renewed slot refreshes its key's expiry, so a
 * counter left by a worker that died ages out once no live job renews it.
 */
export class ConnectionJobSlotCache implements TConnectionJobSlotCache {
  constructor(
    private readonly keyStore: Pick<
      TDomainKeyStore,
      "incrementByAndRefreshExpiryIfUnderLimit" | "decrementByOrDelete" | "setExpiry"
    >
  ) {}

  async tryClaim(connectionId: string, targetHost?: string): Promise<boolean> {
    const connectionKey = slotKey(connectionId);

    if (!targetHost) return this.claim(connectionKey, PER_HOST_LIMIT);

    if (!(await this.claim(connectionKey, PER_CONNECTION_LIMIT))) return false;
    if (await this.claim(slotKey(connectionId, targetHost), PER_HOST_LIMIT)) return true;

    await this.keyStore.decrementByOrDelete(connectionKey);
    return false;
  }

  async release(connectionId: string, targetHost?: string): Promise<void> {
    await this.keyStore.decrementByOrDelete(slotKey(connectionId, targetHost));
    if (targetHost) await this.keyStore.decrementByOrDelete(slotKey(connectionId));
  }

  /**
   * Pushes back the expiry of a held slot so a job running longer than the TTL keeps counting against the limit.
   * The keys are shared counters with no holder identity, so renewal only refreshes keys that still exist and never
   * recreates one: a slot that already expired or was released stays gone. Returns false when a key had expired.
   * Because the counter is shared (secret syncs INCRBY the same key), this extends every job's count, not this job's
   * claim, and true doesn't prove this job is still counted; a per-holder set would need a new key.
   */
  async renew(connectionId: string, targetHost?: string): Promise<boolean> {
    const keys = targetHost ? [slotKey(connectionId, targetHost), slotKey(connectionId)] : [slotKey(connectionId)];
    const refreshed = await Promise.all(keys.map((key) => this.keyStore.setExpiry(key, TTL_SECONDS)));
    return refreshed.every((result) => result === 1);
  }

  private async claim(key: string, limit: number) {
    return (await this.keyStore.incrementByAndRefreshExpiryIfUnderLimit(key, limit, TTL_SECONDS)) !== -1;
  }
}
