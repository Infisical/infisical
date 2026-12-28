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
 * one across all the hosts the connection reaches. Only a claimed slot refreshes its key's expiry, so a counter left
 * by a worker that died ages out.
 */
export class ConnectionJobSlotCache implements TConnectionJobSlotCache {
  constructor(
    private readonly keyStore: Pick<TDomainKeyStore, "incrementByAndRefreshExpiryIfUnderLimit" | "decrementByOrDelete">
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

  private async claim(key: string, limit: number) {
    return (await this.keyStore.incrementByAndRefreshExpiryIfUnderLimit(key, limit, TTL_SECONDS)) !== -1;
  }
}
