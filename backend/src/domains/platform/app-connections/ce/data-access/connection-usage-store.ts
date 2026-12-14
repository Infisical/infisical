import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { CertificateRequestStatus } from "@app/services/certificate-request/certificate-request-types";

import { TConnectionUsageRows } from "../models/connection-usage";
import { TConnectionUsageStore } from "../services/dependencies";

/**
 * Reads the tables of the products that reference a connection. They are read here, rather than through each
 * product, because none of them offers the lookup; move a query out when its product does.
 */
export class ConnectionUsageStore implements TConnectionUsageStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findUsage(connectionId: string, options?: TReadOptions): Promise<TConnectionUsageRows> {
    try {
      const knex = this.connection.reader(options);

      const secretSyncs = await knex(TableName.SecretSync)
        .where(`${TableName.SecretSync}.connectionId`, connectionId)
        .join(TableName.Project, `${TableName.SecretSync}.projectId`, `${TableName.Project}.id`)
        .select(
          knex.ref("name").withSchema(TableName.SecretSync),
          knex.ref("id").withSchema(TableName.SecretSync),
          knex.ref("projectId").withSchema(TableName.SecretSync),
          knex.ref("name").as("projectName").withSchema(TableName.Project),
          knex.ref("slug").as("projectSlug").withSchema(TableName.Project),
          knex.ref("type").as("projectType").withSchema(TableName.Project)
        );

      const secretRotations = await knex(TableName.SecretRotationV2)
        .where(`${TableName.SecretRotationV2}.connectionId`, connectionId)
        .join(TableName.SecretFolder, `${TableName.SecretRotationV2}.folderId`, `${TableName.SecretFolder}.id`)
        .join(TableName.Environment, `${TableName.SecretFolder}.envId`, `${TableName.Environment}.id`)
        .whereNull(`${TableName.Environment}.deleteAfter`)
        .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
        .select(
          knex.ref("name").withSchema(TableName.SecretRotationV2),
          knex.ref("id").withSchema(TableName.SecretRotationV2),
          knex.ref("id").as("projectId").withSchema(TableName.Project),
          knex.ref("name").as("projectName").withSchema(TableName.Project),
          knex.ref("slug").as("projectSlug").withSchema(TableName.Project),
          knex.ref("type").as("projectType").withSchema(TableName.Project)
        );

      const externalCas = await knex(TableName.ExternalCertificateAuthority)
        .where(`${TableName.ExternalCertificateAuthority}.appConnectionId`, connectionId)
        .orWhere(`${TableName.ExternalCertificateAuthority}.dnsAppConnectionId`, connectionId)
        .join(
          TableName.CertificateAuthority,
          `${TableName.ExternalCertificateAuthority}.caId`,
          `${TableName.CertificateAuthority}.id`
        )
        .join(TableName.Project, `${TableName.CertificateAuthority}.projectId`, `${TableName.Project}.id`)
        .select(
          knex.ref("name").withSchema(TableName.CertificateAuthority),
          knex.ref("id").withSchema(TableName.ExternalCertificateAuthority),
          knex.ref("appConnectionId").withSchema(TableName.ExternalCertificateAuthority),
          knex.ref("dnsAppConnectionId").withSchema(TableName.ExternalCertificateAuthority),
          knex.ref("id").as("projectId").withSchema(TableName.Project),
          knex.ref("name").as("projectName").withSchema(TableName.Project),
          knex.ref("slug").as("projectSlug").withSchema(TableName.Project),
          knex.ref("type").as("projectType").withSchema(TableName.Project)
        );

      const dataSources = await knex(TableName.SecretScanningDataSource)
        .where(`${TableName.SecretScanningDataSource}.connectionId`, connectionId)
        .join(TableName.Project, `${TableName.SecretScanningDataSource}.projectId`, `${TableName.Project}.id`)
        .select(
          knex.ref("name").withSchema(TableName.SecretScanningDataSource),
          knex.ref("id").withSchema(TableName.SecretScanningDataSource),
          knex.ref("id").as("projectId").withSchema(TableName.Project),
          knex.ref("name").as("projectName").withSchema(TableName.Project),
          knex.ref("slug").as("projectSlug").withSchema(TableName.Project),
          knex.ref("type").as("projectType").withSchema(TableName.Project)
        );

      return { secretSyncs, secretRotations, dataSources, externalCas } as TConnectionUsageRows;
    } catch (error) {
      throw new DatabaseError({ error, name: "ConnectionUsage: findUsage" });
    }
  }

  // Device posture keeps connection IDs in JSON, so no foreign key stops a delete.
  async findDevicePostureTemplateNames(connectionId: string, options?: TReadOptions): Promise<string[]> {
    try {
      const templates = await this.connection
        .reader(options)(TableName.PamAccountTemplate)
        .whereRaw(`policies -> 'device-posture' -> 'providers' @> ?::jsonb`, [JSON.stringify([{ connectionId }])])
        .select("name");
      return templates.map((template: { name: string }) => template.name);
    } catch (error) {
      throw new DatabaseError({ error, name: "ConnectionUsage: findDevicePostureTemplateNames" });
    }
  }

  // DNS zones are kept in the certificate authority's JSON configuration, so no foreign key stops a delete.
  async hasExternalCaValidatingThrough(connectionId: string): Promise<boolean> {
    try {
      const candidates = await this.connection
        .writer()(TableName.ExternalCertificateAuthority)
        .whereIn("type", [CaType.DIGICERT, CaType.ZEROSSL])
        .whereRaw(`"configuration"::text LIKE ?`, [`%${connectionId}%`])
        .select<{ configuration: unknown }[]>("configuration");

      return candidates.some(({ configuration }) =>
        (configuration as { dnsZones?: { appConnectionId?: string }[] } | null)?.dnsZones?.some(
          (zone) => zone.appConnectionId === connectionId
        )
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "ConnectionUsage: hasExternalCaValidatingThrough" });
    }
  }

  async findPendingCertificateRequestIdsValidatingThrough(connectionId: string, limit: number): Promise<string[]> {
    try {
      const rows = (await this.connection
        .writer()(TableName.CertificateRequests)
        .where("status", CertificateRequestStatus.PENDING_VALIDATION)
        .whereLike("metadata", `%${sanitizeSqlLikeString(connectionId)}%`)
        .select("id", "metadata")
        .limit(limit)) as { id: string; metadata: string | null }[];

      return rows
        .filter(({ metadata }) => {
          try {
            const parsed = JSON.parse(metadata ?? "null") as {
              zerossl?: { dcvRecords?: { appConnectionId?: string }[] };
            } | null;
            return Boolean(parsed?.zerossl?.dcvRecords?.some((record) => record.appConnectionId === connectionId));
          } catch {
            return false;
          }
        })
        .map(({ id }) => id);
    } catch (error) {
      throw new DatabaseError({ error, name: "ConnectionUsage: findPendingCertificateRequestIdsValidatingThrough" });
    }
  }
}
