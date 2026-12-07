import { TableName, TGithubOrgSyncConfigs } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";

import { GithubOrgSyncConfig } from "../models/github-org-sync-config";
import { TGithubOrgSyncConfigStore } from "../services/dependencies";

export class GithubOrgSyncConfigStore implements TGithubOrgSyncConfigStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByOrgId(orgId: string, options?: TReadOptions): Promise<GithubOrgSyncConfig | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.GithubOrgSyncConfig).where({ orgId }).first()) as
        | TGithubOrgSyncConfigs
        | undefined;
      return row ? GithubOrgSyncConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindGithubOrgSyncConfig" });
    }
  }

  async insert(config: GithubOrgSyncConfig): Promise<GithubOrgSyncConfig> {
    try {
      const [row] = await this.connection
        .writer()<TGithubOrgSyncConfigs>(TableName.GithubOrgSyncConfig)
        .insert(config.toJSON())
        .returning("*");
      return GithubOrgSyncConfig.restore(row);
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) {
        throw new RuleViolationError({
          message: `Organization ${config.orgId} already has GitHub Organization sync config.`,
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "CreateGithubOrgSyncConfig" });
    }
  }

  async saveConfiguration(config: GithubOrgSyncConfig): Promise<GithubOrgSyncConfig | null> {
    const { id, githubOrgName, isActive, encryptedGithubOrgAccessToken } = config.toJSON();
    try {
      const [row] = await this.connection
        .writer()<TGithubOrgSyncConfigs>(TableName.GithubOrgSyncConfig)
        .where({ id })
        .update({ githubOrgName, isActive, encryptedGithubOrgAccessToken })
        .returning("*");
      return row ? GithubOrgSyncConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateGithubOrgSyncConfig" });
    }
  }

  async delete(id: string): Promise<GithubOrgSyncConfig | null> {
    try {
      const [row] = await this.connection
        .writer()<TGithubOrgSyncConfigs>(TableName.GithubOrgSyncConfig)
        .where({ id })
        .delete()
        .returning("*");
      return row ? GithubOrgSyncConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteGithubOrgSyncConfig" });
    }
  }
}
