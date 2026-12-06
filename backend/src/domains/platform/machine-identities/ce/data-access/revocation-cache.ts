import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { generateCacheKeyFromData } from "@app/lib/crypto/cache";
import { applyJitter } from "@app/lib/dates";

import { TRevocationCheckedToken } from "../models/revocation-marker";
import { TRevocationCache, TRevocationVerdict } from "../services/dependencies";

// Frozen: KeyStorePrefixes.IdentityRevocationVersion / IdentityRevocationVerdict and their KeyStoreTtls in
// @app/keystore/keystore, which pods of the previous release use.
const versionKey = (identityId: string) => `identity-revocation-version:${identityId}`;
const verdictKey = (identityId: string, fingerprint: string) =>
  `identity-revocation-verdict:${identityId}:${fingerprint}`;
const VERSION_TTL_SECONDS = 604800;
const VERDICT_BASE_TTL_SECONDS = 600;
const VERDICT_JITTER_SECONDS = 120;

// A verdict depends on everything a marker can match on except the org, which the cold path checks against the
// membership instead.
const fingerprintOf = ({ tokenId, issuedAtMs, clientSecretId, authMethod }: TRevocationCheckedToken) =>
  generateCacheKeyFromData([tokenId, issuedAtMs, clientSecretId ?? "", authMethod ?? ""]);

const parseVerdict = (raw: string | null): TRevocationVerdict | null => {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as TRevocationVerdict;
  } catch {
    return null;
  }
};

export class RevocationCache implements TRevocationCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async findVersionAndVerdict(
    token: TRevocationCheckedToken
  ): Promise<{ version: number | null; verdict: TRevocationVerdict | null }> {
    const [versionRaw, verdictRaw] = await Promise.all([
      this.keyStore.getItemPrimary(versionKey(token.identityId)),
      this.keyStore.getItem(verdictKey(token.identityId, fingerprintOf(token)))
    ]);
    return { version: versionRaw === null ? null : Number(versionRaw), verdict: parseVerdict(verdictRaw) };
  }

  async seedVersion(identityId: string): Promise<number | null> {
    const key = versionKey(identityId);
    const existing = await this.keyStore.getItemPrimary(key);
    if (existing !== null) return Number(existing);

    await this.keyStore.setItemWithExpiryNX(key, VERSION_TTL_SECONDS, Date.now());
    const seeded = await this.keyStore.getItemPrimary(key);
    return seeded === null ? null : Number(seeded);
  }

  async putVerdict(token: TRevocationCheckedToken, verdict: TRevocationVerdict): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      verdictKey(token.identityId, fingerprintOf(token)),
      applyJitter(VERDICT_BASE_TTL_SECONDS, VERDICT_JITTER_SECONDS),
      JSON.stringify(verdict)
    );
  }

  async bumpVersion(identityId: string): Promise<void> {
    await this.keyStore.incrementSeededWithExpiry(versionKey(identityId), Date.now(), VERSION_TTL_SECONDS);
  }
}
