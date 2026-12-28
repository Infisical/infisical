import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { logger } from "@app/lib/logger";

import { TFolderAccessRosterCache } from "../services/dependencies";

// The key and TTL are frozen: Secrets' folder access listing, and pods of the previous release, read the same version.
export class FolderAccessRosterCache implements TFolderAccessRosterCache {
  constructor(private readonly keyStore: Pick<TDomainKeyStore, "incrementSeededWithExpiry">) {}

  async invalidate(projectId: string): Promise<void> {
    try {
      // Seeded with the clock so a version that expired never comes back as one a reader still caches.
      await this.keyStore.incrementSeededWithExpiry(
        KeyStorePrefixes.ProjectFolderAccessRosterVersion(projectId),
        Date.now(),
        KeyStoreTtls.ProjectFolderAccessRosterVersionTtlSeconds
      );
    } catch (err) {
      logger.warn(
        { err, projectId },
        `invalidateFolderAccessCache: failed to clear folder access roster cache. projectId: ${projectId}`
      );
    }
  }
}
