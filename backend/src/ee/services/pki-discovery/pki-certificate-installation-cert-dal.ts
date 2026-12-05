import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TPkiCertificateInstallationCerts } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

export type TPkiCertificateInstallationCertDALFactory = ReturnType<typeof pkiCertificateInstallationCertDALFactory>;

export const pkiCertificateInstallationCertDALFactory = (db: TDbClient) => {
  const pkiCertificateInstallationCertOrm = ormify(db, TableName.PkiCertificateInstallationCert);

  const findByInstallationId = async (installationId: string, tx?: Knex) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.PkiCertificateInstallationCert)
        .where({ installationId })
        .orderBy("lastSeenAt", "desc");

      return docs as TPkiCertificateInstallationCerts[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI certificate installation certs by installation ID" });
    }
  };

  const upsertCertLink = async (
    installationId: string,
    certificateId: string,
    data: { firstSeenAt?: Date; lastSeenAt: Date },
    tx?: Knex
  ) => {
    try {
      const [result] = await (tx || db)(TableName.PkiCertificateInstallationCert)
        .insert({
          installationId,
          certificateId,
          firstSeenAt: data.firstSeenAt || data.lastSeenAt,
          lastSeenAt: data.lastSeenAt
        })
        .onConflict(["installationId", "certificateId"])
        // A scan that finishes after a newer one must not move the link's lastSeenAt back.
        .merge({
          lastSeenAt: (tx || db).raw(`GREATEST(??, EXCLUDED."lastSeenAt")`, [
            `${TableName.PkiCertificateInstallationCert}.lastSeenAt`
          ])
        })
        .returning("*");

      return result;
    } catch (error) {
      throw new DatabaseError({ error, name: "Upsert PKI certificate installation cert link" });
    }
  };

  const deleteLinksNotIn = async (installationId: string, certificateIds: string[], tx?: Knex) => {
    try {
      const query = (tx || db)(TableName.PkiCertificateInstallationCert).where({ installationId });
      if (certificateIds.length > 0) void query.whereNotIn("certificateId", certificateIds);
      return await query.delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete PKI certificate installation cert links not in set" });
    }
  };

  return {
    ...pkiCertificateInstallationCertOrm,
    findByInstallationId,
    upsertCertLink,
    deleteLinksNotIn
  };
};
