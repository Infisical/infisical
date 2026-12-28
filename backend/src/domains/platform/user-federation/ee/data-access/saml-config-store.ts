import { TableName, TSamlConfigs } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";

import { SamlConfig } from "../models/saml-config";
import { TSamlConfigStore } from "../services/dependencies";

export const samlConfigurationChanges = (config: SamlConfig): Partial<TSamlConfigs> => {
  const record = config.toJSON();
  return {
    authProvider: record.authProvider,
    isActive: record.isActive,
    enableGroupSync: record.enableGroupSync,
    mfaSignalAttribute: record.mfaSignalAttribute,
    mfaAuthnContexts: record.mfaAuthnContexts,
    mfaAttributeValues: record.mfaAttributeValues,
    encryptedSamlEntryPoint: record.encryptedSamlEntryPoint,
    encryptedSamlIssuer: record.encryptedSamlIssuer,
    encryptedSamlCertificate: record.encryptedSamlCertificate,
    ...(config.isLastUsedReset ? { lastUsed: null } : {})
  };
};

export class SamlConfigStore implements TSamlConfigStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<SamlConfig | null> {
    return this.findOne({ id }, options);
  }

  async findByOrgId(orgId: string, options?: TReadOptions): Promise<SamlConfig | null> {
    return this.findOne({ orgId }, options);
  }

  async findActiveByOrgId(orgId: string, options?: TReadOptions): Promise<SamlConfig | null> {
    return this.findOne({ orgId, isActive: true }, options);
  }

  async listActiveOrgIds(orgIds: string[], options?: TReadOptions): Promise<string[]> {
    if (!orgIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.SamlConfig)
        .where(inList(knex, "orgId", orgIds, "uuid"))
        .where({ isActive: true })
        .distinct("orgId")) as { orgId: string }[];
      return rows.map((row) => row.orgId);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListActiveSamlConfigOrgIds" });
    }
  }

  async insert(config: SamlConfig): Promise<SamlConfig> {
    try {
      const [row] = await this.connection
        .writer()<TSamlConfigs>(TableName.SamlConfig)
        .insert(config.toJSON())
        .returning("*");
      return SamlConfig.restore(row);
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) {
        throw new StateConflictError({
          message: `A SAML configuration already exists for organization with ID '${config.orgId}'.`,
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "CreateSamlConfig" });
    }
  }

  async saveConfiguration(config: SamlConfig): Promise<SamlConfig | null> {
    const record = config.toJSON();
    try {
      const [row] = await this.connection
        .writer()<TSamlConfigs>(TableName.SamlConfig)
        .where({ id: record.id })
        .update(samlConfigurationChanges(config))
        .returning("*");
      return row ? SamlConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateSamlConfig" });
    }
  }

  async saveLastUsed(config: SamlConfig): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.SamlConfig)
        .where({ id: config.id })
        .update({ lastUsed: config.lastUsed });
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateSamlConfigLastUsed" });
    }
  }

  async delete(id: string): Promise<SamlConfig | null> {
    try {
      const [row] = await this.connection
        .writer()<TSamlConfigs>(TableName.SamlConfig)
        .where({ id })
        .delete()
        .returning("*");
      return row ? SamlConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteSamlConfig" });
    }
  }

  private async findOne(filter: Partial<TSamlConfigs>, options?: TReadOptions): Promise<SamlConfig | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.SamlConfig).where(filter).first()) as
        | TSamlConfigs
        | undefined;
      return row ? SamlConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSamlConfig" });
    }
  }
}
