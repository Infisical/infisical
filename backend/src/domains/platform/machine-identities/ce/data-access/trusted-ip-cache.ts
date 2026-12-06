import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { withCache } from "@app/lib/cache/with-cache";
import { delay } from "@app/lib/delay";
import { logger } from "@app/lib/logger";

import { TTrustedIp } from "../models/access-token-policy";
import { TTrustedIpCache } from "../services/dependencies";

// Frozen: KeyStorePrefixes.IdentityTrustedIps and KeyStoreTtls.IdentityTrustedIpsInSeconds in @app/keystore/keystore,
// and the { accessTokenTrustedIps } payload, which pods of the previous release read and write.
const trustedIpsKey = (identityId: string, authMethod: string) => `identity-trusted-ips:${identityId}:${authMethod}`;
const TRUSTED_IPS_TTL_SECONDS = 300;
const REDELETE_DELAY_MS = 1000;

type TTrustedIpsPayload = { accessTokenTrustedIps: TTrustedIp[] | null };

export class TrustedIpCache implements TTrustedIpCache {
  constructor(
    private readonly keyStore: TDomainKeyStore,
    private readonly redeleteDelayMs: number = REDELETE_DELAY_MS
  ) {}

  async getOrLoad(
    { identityId, authMethod }: { identityId: string; authMethod: string },
    load: () => Promise<TTrustedIp[] | null>
  ): Promise<TTrustedIp[] | null> {
    const { accessTokenTrustedIps } = await withCache<TTrustedIpsPayload>({
      keyStore: {
        getItem: (key, prefix) => this.keyStore.getItemPrimary(key, prefix),
        setItemWithExpiry: this.keyStore.setItemWithExpiry
      },
      key: trustedIpsKey(identityId, authMethod),
      ttlSeconds: TRUSTED_IPS_TTL_SECONDS,
      fetcher: async () => ({ accessTokenTrustedIps: (await load()) ?? null })
    });
    return accessTokenTrustedIps;
  }

  async invalidate({ identityId, authMethod }: { identityId: string; authMethod: string }): Promise<void> {
    const key = trustedIpsKey(identityId, authMethod);
    try {
      await this.keyStore.deleteItem(key);
    } catch (error) {
      logger.warn(error, `identity-trusted-ips: failed to invalidate cache [identityId=${identityId}]`);
    }

    void delay(this.redeleteDelayMs)
      .then(() => this.keyStore.deleteItem(key))
      .catch((error) => {
        logger.warn(error, `identity-trusted-ips: failed delayed re-delete [identityId=${identityId}]`);
      });
  }
}
