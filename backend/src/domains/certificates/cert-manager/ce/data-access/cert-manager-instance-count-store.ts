import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TCertManagerInstanceCounts, TCertManagerInstanceCountStore } from "../services/dependencies";

const PKI_ENROLLMENT_TABLES = {
  est: TableName.PkiEstEnrollmentConfig,
  api: TableName.PkiApiEnrollmentConfig,
  acme: TableName.PkiAcmeEnrollmentConfig,
  scep: TableName.PkiScepEnrollmentConfig
};

export class CertManagerInstanceCountStore implements TCertManagerInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TCertManagerInstanceCounts> {
    try {
      const knex = this.connection.reader(options);
      const [
        certificateAuthorities,
        certificates,
        certificatePolicies,
        certificateProfiles,
        pkiApplications,
        pkiSyncs,
        pkiSyncRows,
        pkiDiscoveryConfigs,
        pkiAlerts,
        enrollmentResult
      ] = await Promise.all([
        knex(TableName.CertificateAuthority).count().first(),
        knex(TableName.Certificate).whereNull("deletedAt").count().first(),
        knex(TableName.PkiCertificatePolicy).count().first(),
        knex(TableName.PkiCertificateProfile).count().first(),
        knex(TableName.PkiApplication).count().first(),
        knex(TableName.PkiSync).count().first(),
        knex(TableName.PkiSync).select("destination").count("* as count").groupBy("destination"),
        knex(TableName.PkiDiscoveryConfig).count().first(),
        knex(TableName.PkiAlertsV2).count().first(),
        knex.raw<{ rows: { method: string; count: string }[] }>(
          Object.entries(PKI_ENROLLMENT_TABLES)
            .map(([method, table]) => `SELECT '${method}' AS method, COUNT(*)::text AS count FROM ${table}`)
            .join(" UNION ALL ")
        )
      ]);

      const pkiSyncBreakdown: Record<string, number> = {};
      for (const row of pkiSyncRows as unknown as { destination: string; count: string }[]) {
        pkiSyncBreakdown[row.destination] = toCount(row.count);
      }

      const pkiEnrollmentMethodBreakdown: Record<string, number> = {};
      let pkiEnrollmentMethods = 0;
      for (const row of enrollmentResult.rows) {
        const count = toCount(row.count);
        pkiEnrollmentMethods += count;
        if (count > 0) {
          pkiEnrollmentMethodBreakdown[row.method] = count;
        }
      }

      return {
        certificateAuthorities: toCount(certificateAuthorities?.count),
        certificates: toCount(certificates?.count),
        certificatePolicies: toCount(certificatePolicies?.count),
        certificateProfiles: toCount(certificateProfiles?.count),
        pkiApplications: toCount(pkiApplications?.count),
        pkiSyncs: toCount(pkiSyncs?.count),
        pkiSyncBreakdown,
        pkiDiscoveryConfigs: toCount(pkiDiscoveryConfigs?.count),
        pkiAlerts: toCount(pkiAlerts?.count),
        pkiEnrollmentMethods,
        pkiEnrollmentMethodBreakdown
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "GetCertManagerInstanceCounts" });
    }
  }
}
