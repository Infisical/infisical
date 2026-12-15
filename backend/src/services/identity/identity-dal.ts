import { TDbClient } from "@app/db";
import { IdentityAuthMethod, TableName, TIdentities } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { ormify, selectAllTableCols } from "@app/lib/knex";

export type TIdentityDALFactory = ReturnType<typeof identityDALFactory>;

export const identityDALFactory = (db: TDbClient) => {
  const identityOrm = ormify(db, TableName.Identity);

  const getTrustedIpsByAuthMethod = async (identityId: string, authMethod: IdentityAuthMethod) => {
    const authMethodToTableName = {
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
    } as const;
    const tableName = authMethodToTableName[authMethod];
    if (!tableName) return;
    // Authorization read: must observe the latest committed allowlist. Read from
    // the primary, never a replica.
    const data = await db(tableName).where({ identityId }).first();
    if (!data) return;
    return data.accessTokenTrustedIps;
  };

  // Authorization read: a disabled identity must be refused at once, so this reads the primary, never a replica.
  const isIdentityDisabled = async (identityId: string) => {
    try {
      const identity = await db(TableName.Identity).where({ id: identityId }).select("isDisabled").first();
      return Boolean(identity?.isDisabled);
    } catch (error) {
      throw new DatabaseError({ error, name: "isIdentityDisabled" });
    }
  };

  const getIdentitiesByFilter = async ({
    limit,
    offset,
    searchTerm,
    sortBy
  }: {
    limit: number;
    offset: number;
    searchTerm: string;
    sortBy?: keyof TIdentities;
  }) => {
    try {
      let query = db.replicaNode()(TableName.Identity);

      if (searchTerm) {
        query = query.where((qb) => {
          void qb.whereILike("name", `%${sanitizeSqlLikeString(searchTerm)}%`);
        });
      }

      const countQuery = query.clone();

      if (sortBy) {
        query = query.orderBy(sortBy);
      }

      const [identities, totalResult] = await Promise.all([
        query.limit(limit).offset(offset).select(selectAllTableCols(TableName.Identity)),
        countQuery.countDistinct(`${TableName.Identity}.id`, { as: "count" }).first()
      ]);

      const total = Number(totalResult?.count || 0);

      return {
        identities,
        total
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Get identities by filter" });
    }
  };

  return { ...identityOrm, getTrustedIpsByAuthMethod, getIdentitiesByFilter, isIdentityDisabled };
};
