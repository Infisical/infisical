import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { InviteQuota } from "../models/invite-quota";
import { TInviteQuotaCache } from "../services/dependencies";

// Outlives the UTC day it counts, so the key is never dropped while that day is still running.
const DAILY_COUNTER_TTL_SECONDS = 2 * 24 * 60 * 60;

// The key store answers -1 when the increment would pass the limit.
const OVER_LIMIT = -1;

// Key names and TTLs are frozen: pods of the previous release count the same day under the same key.
export class InviteQuotaCache implements TInviteQuotaCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async reserve(quota: InviteQuota, count: number): Promise<boolean> {
    const total = await this.keyStore.incrementByIfUnderLimitWithFixedExpiry(
      KeyStorePrefixes.OrgInviteDailyCount(quota.orgId, quota.day),
      count,
      InviteQuota.dailyLimit,
      DAILY_COUNTER_TTL_SECONDS
    );
    return total !== OVER_LIMIT;
  }

  async release(quota: InviteQuota, count: number): Promise<void> {
    await this.keyStore.incrementBy(KeyStorePrefixes.OrgInviteDailyCount(quota.orgId, quota.day), -count);
  }

  async findUsed(quota: InviteQuota): Promise<number> {
    return (
      Number(await this.keyStore.getItemPrimary(KeyStorePrefixes.OrgInviteDailyCount(quota.orgId, quota.day))) || 0
    );
  }
}
