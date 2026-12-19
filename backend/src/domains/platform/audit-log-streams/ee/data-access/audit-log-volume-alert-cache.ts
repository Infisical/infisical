import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import type { TAuditLogVolumeAlertCache } from "../services/dependencies";

// Pods of the previous release share this key and week-long TTL, so keeping them means an alert one of them sent isn't
// repeated.
const LAST_ALERTED_ROW_COUNT_KEY = "audit-log-migration-alert-last-row-count";
const TTL_SECONDS = 7 * 24 * 60 * 60;

export class AuditLogVolumeAlertCache implements TAuditLogVolumeAlertCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async findLastAlertedRowCount(): Promise<number> {
    const stored = await this.keyStore.getItem(LAST_ALERTED_ROW_COUNT_KEY);
    return stored ? Number(stored) : 0;
  }

  async saveLastAlertedRowCount(rowCount: number): Promise<void> {
    await this.keyStore.setItemWithExpiry(LAST_ALERTED_ROW_COUNT_KEY, TTL_SECONDS, String(rowCount));
  }
}
