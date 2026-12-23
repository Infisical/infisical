import { TSamlConfigs } from "@app/db/schemas";
import { StateConflictError } from "@app/domains/lib/errors";

import { samlConfigurationChanges } from "../data-access/saml-config-store";
import { SamlConfig } from "../models/saml-config";
import { TSamlConfigStore } from "../services/dependencies";

export class InMemorySamlConfigStore implements TSamlConfigStore {
  private rows: TSamlConfigs[] = [];

  async findById(id: string): Promise<SamlConfig | null> {
    return this.find((row) => row.id === id);
  }

  async findByOrgId(orgId: string): Promise<SamlConfig | null> {
    return this.find((row) => row.orgId === orgId);
  }

  async findActiveByOrgId(orgId: string): Promise<SamlConfig | null> {
    return this.find((row) => row.orgId === orgId && row.isActive);
  }

  async listActiveOrgIds(orgIds: string[]): Promise<string[]> {
    return [...new Set(orgIds)].filter((orgId) => this.rows.some((row) => row.orgId === orgId && row.isActive));
  }

  async insert(config: SamlConfig): Promise<SamlConfig> {
    if (this.rows.some((row) => row.orgId === config.orgId)) {
      throw new StateConflictError({
        message: `A SAML configuration already exists for organization with ID '${config.orgId}'.`
      });
    }
    this.rows.push(config.toJSON());
    return SamlConfig.restore(config.toJSON());
  }

  async saveConfiguration(config: SamlConfig): Promise<SamlConfig | null> {
    const row = this.rows.find((candidate) => candidate.id === config.id);
    if (!row) return null;
    Object.assign(row, { ...samlConfigurationChanges(config), updatedAt: new Date() });
    return SamlConfig.restore(row);
  }

  async saveLastUsed(config: SamlConfig): Promise<void> {
    const row = this.rows.find((candidate) => candidate.id === config.id);
    if (row) row.lastUsed = config.lastUsed;
  }

  async delete(id: string): Promise<SamlConfig | null> {
    const row = this.rows.find((candidate) => candidate.id === id);
    this.rows = this.rows.filter((candidate) => candidate.id !== id);
    return row ? SamlConfig.restore(row) : null;
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TSamlConfigs[]).map((row) => ({ ...row }));
  }

  private find(predicate: (row: TSamlConfigs) => boolean): SamlConfig | null {
    const row = this.rows.find(predicate);
    return row ? SamlConfig.restore(row) : null;
  }
}
