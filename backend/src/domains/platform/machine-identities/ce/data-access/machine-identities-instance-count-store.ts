import { IdentityAuthMethod, TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TMachineIdentitiesInstanceCounts, TMachineIdentitiesInstanceCountStore } from "../services/dependencies";

const AUTH_METHOD_TABLES: Record<IdentityAuthMethod, TableName> = {
  [IdentityAuthMethod.UNIVERSAL_AUTH]: TableName.IdentityUniversalAuth,
  [IdentityAuthMethod.TOKEN_AUTH]: TableName.IdentityTokenAuth,
  [IdentityAuthMethod.KUBERNETES_AUTH]: TableName.IdentityKubernetesAuth,
  [IdentityAuthMethod.GCP_AUTH]: TableName.IdentityGcpAuth,
  [IdentityAuthMethod.AWS_AUTH]: TableName.IdentityAwsAuth,
  [IdentityAuthMethod.AZURE_AUTH]: TableName.IdentityAzureAuth,
  [IdentityAuthMethod.OCI_AUTH]: TableName.IdentityOciAuth,
  [IdentityAuthMethod.OIDC_AUTH]: TableName.IdentityOidcAuth,
  [IdentityAuthMethod.JWT_AUTH]: TableName.IdentityJwtAuth,
  [IdentityAuthMethod.LDAP_AUTH]: TableName.IdentityLdapAuth,
  [IdentityAuthMethod.ALICLOUD_AUTH]: TableName.IdentityAliCloudAuth,
  [IdentityAuthMethod.TLS_CERT_AUTH]: TableName.IdentityTlsCertAuth,
  [IdentityAuthMethod.SPIFFE_AUTH]: TableName.IdentitySpiffeAuth
};

export class MachineIdentitiesInstanceCountStore implements TMachineIdentitiesInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TMachineIdentitiesInstanceCounts> {
    try {
      const knex = this.connection.reader(options);
      const tables = Object.entries(AUTH_METHOD_TABLES);
      const [identityRow, authMethodResult] = await Promise.all([
        knex(TableName.Identity).count().first(),
        knex.raw<{ rows: { method: string; count: string }[] }>(
          tables.map(() => "SELECT ? AS method, COUNT(*)::text AS count FROM ??").join(" UNION ALL "),
          tables.flat()
        )
      ]);

      let authMethods = 0;
      const authMethodBreakdown: Record<string, number> = {};
      for (const row of authMethodResult.rows) {
        const count = toCount(row.count);
        authMethods += count;
        if (count > 0) authMethodBreakdown[row.method] = count;
      }

      return { identities: toCount(identityRow?.count), authMethods, authMethodBreakdown };
    } catch (error) {
      throw new DatabaseError({ error, name: "Count MachineIdentities instance totals" });
    }
  }
}
