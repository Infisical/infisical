import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { logger } from "@app/lib/logger";

import { TPublicJwks, TPublicJwksCache } from "../services/dependencies";

// The key, TTL and payload are frozen: pods of the previous release read and write the same entries during a deploy.
const publicJwksCacheKey = (keyId: string) => `cmek-public-jwks:${keyId}`;
const PUBLIC_JWKS_CACHE_TTL_SECONDS = 60;

export class PublicJwksCache implements TPublicJwksCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async get(keyId: string): Promise<TPublicJwks | null> {
    const raw = await this.keyStore.getItem(publicJwksCacheKey(keyId));
    return raw ? (JSON.parse(raw) as TPublicJwks) : null;
  }

  async set(keyId: string, jwks: TPublicJwks): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      publicJwksCacheKey(keyId),
      PUBLIC_JWKS_CACHE_TTL_SECONDS,
      JSON.stringify(jwks)
    );
  }

  // The entry expires within a minute anyway, so a failed clear must not fail a change that already committed.
  async clear(keyId: string): Promise<void> {
    try {
      await this.keyStore.deleteItem(publicJwksCacheKey(keyId));
    } catch (err) {
      logger.warn(err, `Failed to clear the cached public JWKS for KMS key [keyId=${keyId}]`);
    }
  }
}
