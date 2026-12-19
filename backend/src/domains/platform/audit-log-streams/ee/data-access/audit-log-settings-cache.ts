import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { logger } from "@app/lib/logger";

import type { TEventClassOverridesRecord } from "../models/event-class-overrides";
import type {
  TAuditLogSettingsCache,
  TAuditLogSettingsScope,
  TCachedOrgAuditLogSettings
} from "../services/dependencies";

// Frozen: KeyStorePrefixes.AuditLogOrgSettings / AuditLogProjectSettings and KeyStoreTtls.AuditLogSettingsInSeconds in
// @app/keystore/keystore. Pods of the previous release read and write the same entries.
const orgKey = (orgId: string) => `audit-log-settings-org-${orgId}`;
const projectKey = (orgId: string, projectId: string) => `audit-log-settings-project-${orgId}-${projectId}`;
const TTL_SECONDS = 600;

export class AuditLogSettingsCache implements TAuditLogSettingsCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  // An entry that isn't valid JSON throws, so the caller's own fallback decides.
  async read(
    orgId: string,
    projectId?: string
  ): Promise<{ org: TCachedOrgAuditLogSettings | null; project: TEventClassOverridesRecord | null }> {
    const keys = projectId ? [orgKey(orgId), projectKey(orgId, projectId)] : [orgKey(orgId)];
    let cached: (string | null)[];
    try {
      cached = await this.keyStore.getItems(keys);
    } catch (error) {
      logger.warn(error, `audit-log-settings: failed to read cached settings [keys=${keys.join(",")}]`);
      cached = keys.map(() => null);
    }
    const [org, project] = cached;
    return {
      org: org ? (JSON.parse(org) as TCachedOrgAuditLogSettings) : null,
      project: project ? (JSON.parse(project) as TEventClassOverridesRecord) : null
    };
  }

  async saveOrg(orgId: string, settings: TCachedOrgAuditLogSettings): Promise<void> {
    await this.save(orgKey(orgId), settings);
  }

  async saveProject(orgId: string, projectId: string, overrides: TEventClassOverridesRecord): Promise<void> {
    await this.save(projectKey(orgId, projectId), overrides);
  }

  async invalidate({ orgId, projectId }: TAuditLogSettingsScope): Promise<void> {
    const [key, scopeLog] = projectId
      ? [projectKey(orgId, projectId), `orgId=${orgId}] [projectId=${projectId}`]
      : [orgKey(orgId), `orgId=${orgId}`];
    try {
      await this.keyStore.deleteItem(key);
    } catch (error) {
      logger.warn(error, `audit-log-settings: failed to invalidate cached settings [${scopeLog}]`);
    }
  }

  private async save(key: string, value: unknown): Promise<void> {
    try {
      await this.keyStore.setItemWithExpiry(key, TTL_SECONDS, JSON.stringify(value));
    } catch (error) {
      logger.warn(error, `audit-log-settings: failed to cache settings [key=${key}]`);
    }
  }
}
