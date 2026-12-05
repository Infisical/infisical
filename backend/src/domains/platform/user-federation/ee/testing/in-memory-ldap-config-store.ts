import { TLdapConfigs } from "@app/db/schemas";
import { StateConflictError } from "@app/domains/lib/errors";

import { ldapConfigurationChanges } from "../data-access/ldap-config-store";
import { LdapConfig } from "../models/ldap-config";
import { TLdapConfigStore } from "../services/dependencies";

export class InMemoryLdapConfigStore implements TLdapConfigStore {
  private rows: TLdapConfigs[] = [];

  async findByOrgId(orgId: string): Promise<LdapConfig | null> {
    return this.find((row) => row.orgId === orgId);
  }

  async findActiveByOrgId(orgId: string): Promise<LdapConfig | null> {
    return this.find((row) => row.orgId === orgId && row.isActive);
  }

  async listActiveOrgIds(orgIds: string[]): Promise<string[]> {
    return [...new Set(orgIds)].filter((orgId) => this.rows.some((row) => row.orgId === orgId && row.isActive));
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }): Promise<LdapConfig | null> {
    return this.find((row) => row.id === id && row.orgId === orgId);
  }

  async insert(config: LdapConfig): Promise<LdapConfig> {
    if (this.rows.some((row) => row.orgId === config.orgId)) {
      throw new StateConflictError({
        message: `An LDAP configuration already exists for organization with ID '${config.orgId}'.`
      });
    }
    this.rows.push(config.toJSON());
    return LdapConfig.restore(config.toJSON());
  }

  async saveConfiguration(config: LdapConfig): Promise<LdapConfig | null> {
    const row = this.rows.find((candidate) => candidate.id === config.id);
    if (!row) return null;
    Object.assign(row, { ...ldapConfigurationChanges(config), updatedAt: new Date() });
    return LdapConfig.restore(row);
  }

  async saveLastUsed(config: LdapConfig): Promise<void> {
    const row = this.rows.find((candidate) => candidate.id === config.id);
    if (row) row.lastUsed = config.lastUsed;
  }

  async delete(id: string): Promise<LdapConfig | null> {
    const row = this.rows.find((candidate) => candidate.id === id);
    this.rows = this.rows.filter((candidate) => candidate.id !== id);
    return row ? LdapConfig.restore(row) : null;
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TLdapConfigs[]).map((row) => ({ ...row }));
  }

  private find(predicate: (row: TLdapConfigs) => boolean): LdapConfig | null {
    const row = this.rows.find(predicate);
    return row ? LdapConfig.restore(row) : null;
  }
}
