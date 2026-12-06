import { IdentityAuthMethod, TableName, TIdentities } from "@app/db/schemas";
import { ReadFrom, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { TTrustedIp } from "../models/access-token-policy";
import { Identity } from "../models/identity";
import { TIdentityStore } from "../services/dependencies";

const AUTH_METHOD_TABLES: Record<IdentityAuthMethod, TableName> = {
  [IdentityAuthMethod.TOKEN_AUTH]: TableName.IdentityTokenAuth,
  [IdentityAuthMethod.UNIVERSAL_AUTH]: TableName.IdentityUniversalAuth,
  [IdentityAuthMethod.KUBERNETES_AUTH]: TableName.IdentityKubernetesAuth,
  [IdentityAuthMethod.GCP_AUTH]: TableName.IdentityGcpAuth,
  [IdentityAuthMethod.ALICLOUD_AUTH]: TableName.IdentityAliCloudAuth,
  [IdentityAuthMethod.AWS_AUTH]: TableName.IdentityAwsAuth,
  [IdentityAuthMethod.AZURE_AUTH]: TableName.IdentityAzureAuth,
  [IdentityAuthMethod.TLS_CERT_AUTH]: TableName.IdentityTlsCertAuth,
  [IdentityAuthMethod.OCI_AUTH]: TableName.IdentityOciAuth,
  [IdentityAuthMethod.OIDC_AUTH]: TableName.IdentityOidcAuth,
  [IdentityAuthMethod.JWT_AUTH]: TableName.IdentityJwtAuth,
  [IdentityAuthMethod.LDAP_AUTH]: TableName.IdentityLdapAuth,
  [IdentityAuthMethod.SPIFFE_AUTH]: TableName.IdentitySpiffeAuth
};

const toRecord = (row: TIdentities) => ({
  id: row.id,
  name: row.name,
  orgId: row.orgId,
  projectId: row.projectId ?? null,
  hasDeleteProtection: row.hasDeleteProtection,
  authMethod: row.authMethod ?? null,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
});

export class IdentityStore implements TIdentityStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(identityId: string, options?: TReadOptions): Promise<Identity | null> {
    if (!isUuidV4(identityId)) return null;
    try {
      const row = (await this.connection.reader(options)(TableName.Identity).where({ id: identityId }).first()) as
        | TIdentities
        | undefined;
      return row ? Identity.restore(toRecord(row)) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityById" });
    }
  }

  async insert(identity: Identity): Promise<void> {
    try {
      await this.connection.writer()(TableName.Identity).insert(identity.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertIdentity" });
    }
  }

  async update(identity: Identity): Promise<void> {
    const { id, name, hasDeleteProtection } = identity.toJSON();
    try {
      await this.connection.writer()(TableName.Identity).where({ id }).update({ name, hasDeleteProtection });
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateIdentity" });
    }
  }

  async deleteById(identityId: string): Promise<boolean> {
    if (!isUuidV4(identityId)) return false;
    try {
      const deleted = await this.connection.writer()(TableName.Identity).where({ id: identityId }).delete();
      return deleted > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteIdentity" });
    }
  }

  async findTrustedIpsByAuthMethod(identityId: string, authMethod: IdentityAuthMethod): Promise<TTrustedIp[] | null> {
    const tableName = AUTH_METHOD_TABLES[authMethod];
    if (!tableName || !isUuidV4(identityId)) return null;
    try {
      const row = (await this.connection
        .reader({ readFrom: ReadFrom.Primary })(tableName)
        .where({ identityId })
        .first("accessTokenTrustedIps")) as { accessTokenTrustedIps: TTrustedIp[] | null } | undefined;
      return row?.accessTokenTrustedIps ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityTrustedIpsByAuthMethod" });
    }
  }
}
