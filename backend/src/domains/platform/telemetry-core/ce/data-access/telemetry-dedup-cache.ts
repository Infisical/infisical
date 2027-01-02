import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { logger } from "@app/lib/logger";

import type { TTelemetryDedupCache } from "../services/dependencies";

// Frozen: pods of the previous release claim the same keys.
const DedupKeys = {
  userIdentify: (distinctId: string) => `telemetry-identify:${distinctId}`,
  identityIdentify: (identityId: string, authMethod: string) =>
    `telemetry-identify-identity:${identityId}-${authMethod}`,
  groupRefresh: (orgId: string) => `telemetry-group-identify:${orgId}`
};

const IDENTIFY_WINDOW_SECONDS = 24 * 60 * 60;
const GROUP_REFRESH_WINDOW_SECONDS = 60 * 60;

// Short, to bound memory while Redis is down.
const FALLBACK_WINDOW_MS = 5 * 60 * 1000;

export class TelemetryDedupCache implements TTelemetryDedupCache {
  // Stands in for Redis while it is down, so a pod doesn't identify the same actor on every request.
  private readonly fallbackClaims = new Set<string>();

  constructor(private readonly keyStore: TDomainKeyStore) {}

  async claimEvent({ key, ttlSeconds }: { key: string; ttlSeconds: number }): Promise<boolean> {
    try {
      return await this.claim(key, ttlSeconds);
    } catch (error) {
      logger.error(error, `Failed to claim a telemetry event, so it may be recorded twice [key=${key}]`);
      return true;
    }
  }

  claimUserIdentify(distinctId: string): Promise<boolean> {
    return this.claimIdentify(DedupKeys.userIdentify(distinctId));
  }

  claimIdentityIdentify({ identityId, authMethod }: { identityId: string; authMethod?: string }): Promise<boolean> {
    return this.claimIdentify(DedupKeys.identityIdentify(identityId, authMethod ?? ""));
  }

  claimGroupRefresh(orgId: string): Promise<boolean> {
    return this.claim(DedupKeys.groupRefresh(orgId), GROUP_REFRESH_WINDOW_SECONDS);
  }

  private async claim(key: string, windowSeconds: number): Promise<boolean> {
    return Boolean(await this.keyStore.setItemWithExpiryNX(key, windowSeconds, "1"));
  }

  private async claimIdentify(key: string): Promise<boolean> {
    try {
      return await this.claim(key, IDENTIFY_WINDOW_SECONDS);
    } catch (error) {
      logger.error(error, `Failed to claim a PostHog identify, falling back to this pod's memory [key=${key}]`);
      if (this.fallbackClaims.has(key)) return false;
      this.fallbackClaims.add(key);
      setTimeout(() => this.fallbackClaims.delete(key), FALLBACK_WINDOW_MS).unref();
      return true;
    }
  }
}
