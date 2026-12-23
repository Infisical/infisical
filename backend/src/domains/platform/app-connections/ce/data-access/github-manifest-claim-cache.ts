import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TGitHubManifestClaimCache } from "../services/dependencies";

const NAME_LOCK_TTL_SECONDS = 60;

type TScope = { orgId: string; projectId: string | null };

// Don't change these keys: pods on the previous release use the same ones during a rolling deploy.
const stateKey = (jti: string) => `used-github-manifest-state:${jti}`;
const nameKey = ({ orgId, projectId }: TScope, name: string) =>
  `github-manifest-name-lock:${orgId}:${projectId ?? "org"}:${name}`;

/**
 * A state token is claimed once and held until it expires, so a replayed callback can't register a second app. The
 * name lock covers one registration and has no owner, so a slow registration can release a lock someone else took.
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
