import { TOidcConfigs } from "@app/db/schemas";
import { StateConflictError } from "@app/domains/lib/errors";

import { oidcConfigurationChanges } from "../data-access/oidc-config-store";
import { OidcConfig } from "../models/oidc-config";
import { TOidcConfigStore } from "../services/dependencies";

export class InMemoryOidcConfigStore implements TOidcConfigStore {
  private rows: TOidcConfigs[] = [];

  async findByOrgId(orgId: string): Promise<OidcConfig | null> {
    const row = this.rows.find((candidate) => candidate.orgId === orgId);
    return row ? OidcConfig.restore(row) : null;
  }

  async findActiveByOrgId(orgId: string): Promise<OidcConfig | null> {
    const row = this.rows.find((candidate) => candidate.orgId === orgId && candidate.isActive);
    return row ? OidcConfig.restore(row) : null;
  }

  async listActiveOrgIds(orgIds: string[]): Promise<string[]> {
    return [...new Set(orgIds)].filter((orgId) => this.rows.some((row) => row.orgId === orgId && row.isActive));
  }

  async insert(config: OidcConfig): Promise<OidcConfig> {
    if (this.rows.some((row) => row.orgId === config.orgId)) {
      throw new StateConflictError({
        message: `An OIDC configuration already exists for organization with ID '${config.orgId}'.`
      });
    }
    this.rows.push(config.toJSON());
    return OidcConfig.restore(config.toJSON());
  }

  async saveConfiguration(config: OidcConfig): Promise<OidcConfig | null> {
    const row = this.rows.find((candidate) => candidate.id === config.id);
    if (!row) return null;
    Object.assign(row, { ...oidcConfigurationChanges(config), updatedAt: new Date() });
    return OidcConfig.restore(row);
  }

  async saveLastUsed(config: OidcConfig): Promise<void> {
    const row = this.rows.find((candidate) => candidate.id === config.id);
    if (row) row.lastUsed = config.lastUsed;
  }

  async delete(id: string): Promise<OidcConfig | null> {
    const row = this.rows.find((candidate) => candidate.id === id);
    this.rows = this.rows.filter((candidate) => candidate.id !== id);
    return row ? OidcConfig.restore(row) : null;
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TOidcConfigs[]).map((row) => ({ ...row }));
  }
}
