import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TAlertChannelTestCooldownCache } from "../services/dependencies";

// The key name is frozen: old pods share the cooldown during a rolling deploy.
const cooldownKey = (orgId: string, actorId: string, channelType: string) =>
  `alert-channel-test-cooldown:${orgId}:${actorId}:${channelType}`;

export const ALERT_CHANNEL_TEST_COOLDOWN_IN_SECONDS = 60;

export class AlertChannelTestCooldownCache implements TAlertChannelTestCooldownCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async claim(input: {
    orgId: string;
    actorId: string;
    channelType: string;
  }): Promise<{ claimed: true } | { claimed: false; retryAfterSeconds: number }> {
    const key = cooldownKey(input.orgId, input.actorId, input.channelType);
    const acquired = await this.keyStore.setItemWithExpiryNX(key, ALERT_CHANNEL_TEST_COOLDOWN_IN_SECONDS, "1");
    if (acquired) return { claimed: true };

    const remaining = await this.keyStore.ttl(key);
    return {
      claimed: false,
      retryAfterSeconds: remaining > 0 ? remaining : ALERT_CHANNEL_TEST_COOLDOWN_IN_SECONDS
    };
  }
}
