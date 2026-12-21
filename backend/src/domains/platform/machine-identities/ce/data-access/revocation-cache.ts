import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { generateCacheKeyFromData } from "@app/lib/crypto/cache";
import { applyJitter } from "@app/lib/dates";

import { RevocationDenyReason, TRevocationCheckedToken } from "../models/revocation-marker";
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

// A corrupt version reads as missing, so no verdict is trusted or stamped against it until it is bumped. Legacy read
// it as NaN, which matched no verdict and stamped allows nobody could match: the same cold path on every request.
const parseVersion = (raw: string | null): number | null => {
  if (raw === null) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
};

const DENY_REASONS = new Set<string>(Object.values(RevocationDenyReason));

// A deny reason this release does not know still refuses, with the auth method message, as legacy's default did.
const parseVerdict = (raw: string | null): TRevocationVerdict | null => {
  if (!raw) return null;
  let parsed: TRevocationVerdict | null;
  try {
    parsed = JSON.parse(raw) as TRevocationVerdict | null;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.deny && !DENY_REASONS.has(parsed.deny)) return { ...parsed, deny: RevocationDenyReason.AuthMethod };
  return parsed;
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
    return { version: parseVersion(versionRaw), verdict: parseVerdict(verdictRaw) };
  }

  async seedVersion(identityId: string): Promise<number | null> {
    const key = versionKey(identityId);
    const existing = await this.keyStore.getItemPrimary(key);
    if (existing !== null) return parseVersion(existing);

    await this.keyStore.setItemWithExpiryNX(key, VERSION_TTL_SECONDS, Date.now());
    return parseVersion(await this.keyStore.getItemPrimary(key));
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
