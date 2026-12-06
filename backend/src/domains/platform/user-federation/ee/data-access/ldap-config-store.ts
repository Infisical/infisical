import { TableName, TLdapConfigs } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";

import { LdapConfig } from "../models/ldap-config";
import { TLdapConfigStore } from "../services/dependencies";

export const ldapConfigurationChanges = (config: LdapConfig): Partial<TLdapConfigs> => {
  const record = config.toJSON();
  return {
    isActive: record.isActive,
    url: record.url,
    searchBase: record.searchBase,
    searchFilter: record.searchFilter,
    groupSearchBase: record.groupSearchBase,
    groupSearchFilter: record.groupSearchFilter,
    uniqueUserAttribute: record.uniqueUserAttribute,
    encryptedLdapBindDN: record.encryptedLdapBindDN,
    encryptedLdapBindPass: record.encryptedLdapBindPass,
    encryptedLdapCaCertificate: record.encryptedLdapCaCertificate,
    encryptedLdapClientCertificate: record.encryptedLdapClientCertificate,
    encryptedLdapClientKeyCertificate: record.encryptedLdapClientKeyCertificate,
    ...(config.isLastUsedReset ? { lastUsed: null } : {})
  };
};

export class LdapConfigStore implements TLdapConfigStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByOrgId(orgId: string, options?: TReadOptions): Promise<LdapConfig | null> {
    return this.findOne({ orgId }, options);
  }

  async findActiveByOrgId(orgId: string, options?: TReadOptions): Promise<LdapConfig | null> {
    return this.findOne({ orgId, isActive: true }, options);
  }

  async listActiveOrgIds(orgIds: string[], options?: TReadOptions): Promise<string[]> {
    if (!orgIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.LdapConfig)
        .where(inList(knex, "orgId", orgIds, "uuid"))
        .where({ isActive: true })
        .distinct("orgId")) as { orgId: string }[];
      return rows.map((row) => row.orgId);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListActiveLdapConfigOrgIds" });
    }
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }, options?: TReadOptions): Promise<LdapConfig | null> {
    return this.findOne({ id, orgId }, options);
  }

  async insert(config: LdapConfig): Promise<LdapConfig> {
    try {
      const [row] = await this.connection
        .writer()<TLdapConfigs>(TableName.LdapConfig)
        .insert(config.toJSON())
        .returning("*");
      return LdapConfig.restore(row);
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) {
        throw new StateConflictError({
          message: `An LDAP configuration already exists for organization with ID '${config.orgId}'.`,
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "CreateLdapConfig" });
    }
  }

  async saveConfiguration(config: LdapConfig): Promise<LdapConfig | null> {
    const record = config.toJSON();
    try {
      const [row] = await this.connection
        .writer()<TLdapConfigs>(TableName.LdapConfig)
        .where({ id: record.id })
        .update(ldapConfigurationChanges(config))
        .returning("*");
      return row ? LdapConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateLdapConfig" });
    }
  }

  async saveLastUsed(config: LdapConfig): Promise<void> {
    try {
      await this.connection
        .writer()<TLdapConfigs>(TableName.LdapConfig)
        .where({ id: config.id })
        .update({ lastUsed: config.lastUsed });
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateLdapConfigLastUsed" });
    }
  }

  async delete(id: string): Promise<LdapConfig | null> {
    try {
      const [row] = await this.connection
        .writer()<TLdapConfigs>(TableName.LdapConfig)
        .where({ id })
        .delete()
        .returning("*");
      return row ? LdapConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteLdapConfig" });
    }
  }

  private async findOne(filter: Partial<TLdapConfigs>, options?: TReadOptions): Promise<LdapConfig | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.LdapConfig).where(filter).first()) as
        | TLdapConfigs
        | undefined;
      return row ? LdapConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindLdapConfig" });
    }
  }
}
