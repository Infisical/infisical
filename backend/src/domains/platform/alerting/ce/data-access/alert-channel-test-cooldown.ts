import { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";

import { TAlertChannelTestCooldown } from "../services/dependencies";

export class AlertChannelTestCooldown implements TAlertChannelTestCooldown {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async claim(input: {
    orgId: string;
    actorId: string;
    channelType: string;
  }): Promise<{ claimed: true } | { claimed: false; retryAfterSeconds: number }> {
    const key = KeyStorePrefixes.AlertChannelTestCooldown(input.orgId, input.actorId, input.channelType);
    const acquired = await this.keyStore.setItemWithExpiryNX(key, KeyStoreTtls.AlertChannelTestCooldownInSeconds, "1");
    if (acquired) return { claimed: true };

    const remaining = await this.keyStore.ttl(key);
    return {
      claimed: false,
      retryAfterSeconds: remaining > 0 ? remaining : KeyStoreTtls.AlertChannelTestCooldownInSeconds
    };
  }
}
