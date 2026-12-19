import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TStreamFlushDebounceCache } from "../services/dependencies";

// Frozen: KeyStorePrefixes.AuditLogStreamFlushDebounce in @app/keystore/keystore, which old pods set too.
const debounceKey = (streamId: string) => `audit-log-stream:${streamId}:flush-debounce`;

export class StreamFlushDebounceCache implements TStreamFlushDebounceCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async claim(streamId: string, windowMs: number): Promise<boolean> {
    return Boolean(await this.keyStore.setItemWithExpiryNX(debounceKey(streamId), Math.ceil(windowMs / 1_000), "1"));
  }
}
