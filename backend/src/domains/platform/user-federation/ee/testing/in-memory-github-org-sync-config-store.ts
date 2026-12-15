import { TGithubOrgSyncConfigs } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";

import { GithubOrgSyncConfig } from "../models/github-org-sync-config";
import { TGithubOrgSyncConfigStore } from "../services/dependencies";

export class InMemoryGithubOrgSyncConfigStore implements TGithubOrgSyncConfigStore {
  private rows: TGithubOrgSyncConfigs[] = [];

  async findByOrgId(orgId: string): Promise<GithubOrgSyncConfig | null> {
    const row = this.rows.find((candidate) => candidate.orgId === orgId);
    return row ? GithubOrgSyncConfig.restore(row) : null;
  }

  async insert(config: GithubOrgSyncConfig): Promise<GithubOrgSyncConfig> {
    if (this.rows.some((row) => row.orgId === config.orgId)) {
      throw new RuleViolationError({
        message: `Organization ${config.orgId} already has GitHub Organization sync config.`
      });
    }
    this.rows.push(config.toJSON());
    return GithubOrgSyncConfig.restore(config.toJSON());
  }

  async saveConfiguration(config: GithubOrgSyncConfig): Promise<GithubOrgSyncConfig | null> {
    const row = this.rows.find((candidate) => candidate.id === config.id);
    if (!row) return null;
    const { githubOrgName, isActive, encryptedGithubOrgAccessToken } = config.toJSON();
    Object.assign(row, { githubOrgName, isActive, encryptedGithubOrgAccessToken, updatedAt: new Date() });
    return GithubOrgSyncConfig.restore(row);
  }

  async delete(id: string): Promise<GithubOrgSyncConfig | null> {
    const row = this.rows.find((candidate) => candidate.id === id);
    this.rows = this.rows.filter((candidate) => candidate.id !== id);
    return row ? GithubOrgSyncConfig.restore(row) : null;
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TGithubOrgSyncConfigs[]).map((row) => ({ ...row }));
  }
}
