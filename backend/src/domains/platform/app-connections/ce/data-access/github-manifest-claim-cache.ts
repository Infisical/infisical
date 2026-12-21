import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TGitHubManifestClaimCache } from "../services/dependencies";

const NAME_LOCK_TTL_SECONDS = 60;

type TScope = { orgId: string; projectId: string | null };

// Same keys as KeyStorePrefixes.UsedGitHubManifestState and GitHubManifestNameLock, which pods of the previous release
// still use during a rolling deploy. Not imported, since ce/ takes @app/keystore/keystore only as a type.
const stateKey = (jti: string) => `used-github-manifest-state:${jti}`;
const nameKey = ({ orgId, projectId }: TScope, name: string) =>
  `github-manifest-name-lock:${orgId}:${projectId ?? "org"}:${name}`;

/**
 * A manifest state token is claimed once and kept until it expires, so a replayed callback can't register a second
 * app. The name lock only spans one registration and isn't tied to its holder: a registration that outlives it can
 * release a lock someone else took since.
 */
export class GitHubManifestClaimCache implements TGitHubManifestClaimCache {
  constructor(private readonly keyStore: Pick<TDomainKeyStore, "setItemWithExpiryNX" | "deleteItem">) {}

  async claimState(jti: string, ttlSeconds: number): Promise<boolean> {
    return (await this.keyStore.setItemWithExpiryNX(stateKey(jti), ttlSeconds, "1")) !== null;
  }

  async releaseState(jti: string): Promise<void> {
    await this.keyStore.deleteItem(stateKey(jti));
  }

  async claimName(scope: TScope, name: string): Promise<boolean> {
    return (await this.keyStore.setItemWithExpiryNX(nameKey(scope, name), NAME_LOCK_TTL_SECONDS, "1")) !== null;
  }

  async releaseName(scope: TScope, name: string): Promise<void> {
    await this.keyStore.deleteItem(nameKey(scope, name));
  }
}
