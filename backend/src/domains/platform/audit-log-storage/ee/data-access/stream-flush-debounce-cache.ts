import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TStreamFlushDebounceCache } from "../services/dependencies";

// Frozen: pods of the previous release set the same key during a rolling deploy.
const debounceKey = (streamId: string) => `audit-log-stream:${streamId}:flush-debounce`;

export class StreamFlushDebounceCache implements TStreamFlushDebounceCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async claim(streamId: string, windowMs: number): Promise<boolean> {
    return Boolean(await this.keyStore.setItemWithExpiryNX(debounceKey(streamId), Math.ceil(windowMs / 1_000), "1"));
  }
}
