import { TableName, TOidcConfigs } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";

import { OidcConfig } from "../models/oidc-config";
import { TOidcConfigStore } from "../services/dependencies";

export const oidcConfigurationChanges = (config: OidcConfig): Partial<TOidcConfigs> => {
  const record = config.toJSON();
  return {
    configurationType: record.configurationType,
    discoveryURL: record.discoveryURL,
    issuer: record.issuer,
    authorizationEndpoint: record.authorizationEndpoint,
    tokenEndpoint: record.tokenEndpoint,
    userinfoEndpoint: record.userinfoEndpoint,
    jwksUri: record.jwksUri,
    allowedEmailDomains: record.allowedEmailDomains,
    isActive: record.isActive,
    manageGroupMemberships: record.manageGroupMemberships,
    jwtSignatureAlgorithm: record.jwtSignatureAlgorithm,
    mfaClaimName: record.mfaClaimName,
    mfaAmrValues: record.mfaAmrValues,
    trustAssertedEmails: record.trustAssertedEmails,
    groupsClaimName: record.groupsClaimName,
    additionalScopes: record.additionalScopes,
    encryptedOidcClientId: record.encryptedOidcClientId,
    encryptedOidcClientSecret: record.encryptedOidcClientSecret,
    ...(config.isLastUsedReset ? { lastUsed: null } : {})
  };
};

export class OidcConfigStore implements TOidcConfigStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByOrgId(orgId: string, options?: TReadOptions): Promise<OidcConfig | null> {
    return this.findOne({ orgId }, options);
  }

  async findActiveByOrgId(orgId: string, options?: TReadOptions): Promise<OidcConfig | null> {
    return this.findOne({ orgId, isActive: true }, options);
  }

  async listActiveOrgIds(orgIds: string[], options?: TReadOptions): Promise<string[]> {
    if (!orgIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.OidcConfig)
        .where(inList(knex, "orgId", orgIds, "uuid"))
        .where({ isActive: true })
        .distinct("orgId")) as { orgId: string }[];
      return rows.map((row) => row.orgId);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListActiveOidcConfigOrgIds" });
    }
  }

  async insert(config: OidcConfig): Promise<OidcConfig> {
    try {
      const [row] = await this.connection
        .writer()<TOidcConfigs>(TableName.OidcConfig)
        .insert(config.toJSON())
        .returning("*");
      return OidcConfig.restore(row);
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) {
        throw new StateConflictError({
          message: `An OIDC configuration already exists for organization with ID '${config.orgId}'.`,
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "CreateOidcConfig" });
    }
  }

  async saveConfiguration(config: OidcConfig): Promise<OidcConfig | null> {
    const record = config.toJSON();
    try {
      const [row] = await this.connection
        .writer()<TOidcConfigs>(TableName.OidcConfig)
        .where({ id: record.id })
        .update(oidcConfigurationChanges(config))
        .returning("*");
      return row ? OidcConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateOidcConfig" });
    }
  }

  async saveLastUsed(config: OidcConfig): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.OidcConfig)
        .where({ id: config.id })
        .update({ lastUsed: config.lastUsed });
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateOidcConfigLastUsed" });
    }
  }

  async delete(id: string): Promise<OidcConfig | null> {
    try {
      const [row] = await this.connection
        .writer()<TOidcConfigs>(TableName.OidcConfig)
        .where({ id })
        .delete()
        .returning("*");
      return row ? OidcConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteOidcConfig" });
    }
  }

  private async findOne(filter: Partial<TOidcConfigs>, options?: TReadOptions): Promise<OidcConfig | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.OidcConfig).where(filter).first()) as
        | TOidcConfigs
        | undefined;
      return row ? OidcConfig.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOidcConfig" });
    }
  }
}
