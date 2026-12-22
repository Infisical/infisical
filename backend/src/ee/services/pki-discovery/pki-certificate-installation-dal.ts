import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TPkiCertificateInstallations } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { ormify, selectAllTableCols } from "@app/lib/knex";

import { PkiCloudLocationKind, PkiInstallationLocationType } from "./pki-discovery-types";

const SEARCHED_LOCATION_DETAILS = [
  "hostname",
  "ipAddress",
  "hostIdentifier",
  "filePath",
  "clusterName",
  "namespace",
  "secretName",
  "arn",
  "accountId",
  "region"
];
const DELETE_BATCH_SIZE = 500;
const MAX_CERTIFICATE_NAMES = 10;

export type TPkiCertificateInstallationDALFactory = ReturnType<typeof pkiCertificateInstallationDALFactory>;

export const pkiCertificateInstallationDALFactory = (db: TDbClient) => {
  const pkiCertificateInstallationOrm = ormify(db, TableName.PkiCertificateInstallation);

  const findByProjectId = async (
    projectId: string,
    {
      offset = 0,
      limit = 25,
      discoveryId,
      certificateId,
      search,
      tx
    }: {
      offset?: number;
      limit?: number;
      discoveryId?: string;
      certificateId?: string;
      search?: string;
      tx?: Knex;
    } = {}
  ) => {
    try {
      const knex = tx || db.replicaNode();

      const linkedCertificates = () =>
        knex(TableName.PkiCertificateInstallationCert)
          .join(
            TableName.Certificate,
            `${TableName.PkiCertificateInstallationCert}.certificateId`,
            `${TableName.Certificate}.id`
          )
          .where(
            `${TableName.PkiCertificateInstallationCert}.installationId`,
            knex.ref(`${TableName.PkiCertificateInstallation}.id`)
          );

      const query: Knex.QueryBuilder = knex(TableName.PkiCertificateInstallation)
        .select(selectAllTableCols(TableName.PkiCertificateInstallation))
        .select(knex.raw(`(?)::int as "certificatesCount"`, [linkedCertificates().count("*")]))
        .select(
          knex.raw(`ARRAY(?) as "certificateNames"`, [
            linkedCertificates()
              .select(`${TableName.Certificate}.commonName`)
              .orderBy([
                { column: `${TableName.PkiCertificateInstallationCert}.lastSeenAt`, order: "desc" },
                { column: `${TableName.Certificate}.commonName`, order: "asc" },
                { column: `${TableName.Certificate}.id`, order: "asc" }
              ])
              .limit(MAX_CERTIFICATE_NAMES)
          ])
        )
        .select(
          knex.raw(`(?) as "discoveryName"`, [
            knex(TableName.PkiDiscoveryInstallation)
              .select(`${TableName.PkiDiscoveryConfig}.name`)
              .join(
                TableName.PkiDiscoveryConfig,
                `${TableName.PkiDiscoveryInstallation}.discoveryId`,
                `${TableName.PkiDiscoveryConfig}.id`
              )
              .where(
                `${TableName.PkiDiscoveryInstallation}.installationId`,
                knex.ref(`${TableName.PkiCertificateInstallation}.id`)
              )
              // The links have no index on installationId alone. Without this, each row probes every project's jobs.
              .where(`${TableName.PkiDiscoveryConfig}.projectId`, projectId)
              .orderBy(`${TableName.PkiDiscoveryInstallation}.lastScannedAt`, "desc")
              .limit(1)
          ])
        )
        .where(`${TableName.PkiCertificateInstallation}.projectId`, projectId);

      if (discoveryId) {
        void query
          .join(
            TableName.PkiDiscoveryInstallation,
            `${TableName.PkiCertificateInstallation}.id`,
            `${TableName.PkiDiscoveryInstallation}.installationId`
          )
          .where(`${TableName.PkiDiscoveryInstallation}.discoveryId`, discoveryId);
      }

      if (certificateId) {
        void query
          .join(
            `${TableName.PkiCertificateInstallationCert} as cert_filter`,
            `${TableName.PkiCertificateInstallation}.id`,
            "cert_filter.installationId"
          )
          .where("cert_filter.certificateId", certificateId);
      }

      if (search) {
        const sanitizedSearch = sanitizeSqlLikeString(search);
        void query.andWhere((qb: Knex.QueryBuilder) => {
          void qb.whereILike(`${TableName.PkiCertificateInstallation}.name`, `%${sanitizedSearch}%`);
          SEARCHED_LOCATION_DETAILS.forEach((field) => {
            void qb.orWhereRaw(`"${TableName.PkiCertificateInstallation}"."locationDetails"->>? ILIKE ?`, [
              field,
              `%${sanitizedSearch}%`
            ]);
          });
        });
      }

      const docs = (await query
        .orderBy(`${TableName.PkiCertificateInstallation}.lastSeenAt`, "desc")
        .offset(offset)
        .limit(limit)) as (TPkiCertificateInstallations & {
        certificatesCount: number;
        certificateNames: string[];
        discoveryName: string | null;
      })[];

      return docs.map((doc) => ({ ...doc, primaryCertName: doc.certificateNames[0] ?? null }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI certificate installations by project ID" });
    }
  };

  const countByProjectId = async (
    projectId: string,
    {
      discoveryId,
      certificateId,
      search,
      tx
    }: { discoveryId?: string; certificateId?: string; search?: string; tx?: Knex } = {}
  ): Promise<number> => {
    try {
      const knex = tx || db.replicaNode();

      const query: Knex.QueryBuilder = knex(TableName.PkiCertificateInstallation).where(
        `${TableName.PkiCertificateInstallation}.projectId`,
        projectId
      );

      if (discoveryId) {
        void query
          .join(
            TableName.PkiDiscoveryInstallation,
            `${TableName.PkiCertificateInstallation}.id`,
            `${TableName.PkiDiscoveryInstallation}.installationId`
          )
          .where(`${TableName.PkiDiscoveryInstallation}.discoveryId`, discoveryId);
      }

      if (certificateId) {
        void query
          .join(
            `${TableName.PkiCertificateInstallationCert} as cert_filter`,
            `${TableName.PkiCertificateInstallation}.id`,
            "cert_filter.installationId"
          )
          .where("cert_filter.certificateId", certificateId);
      }

      if (search) {
        const sanitizedSearch = sanitizeSqlLikeString(search);
        void query.andWhere((qb: Knex.QueryBuilder) => {
          void qb.whereILike(`${TableName.PkiCertificateInstallation}.name`, `%${sanitizedSearch}%`);
          SEARCHED_LOCATION_DETAILS.forEach((field) => {
            void qb.orWhereRaw(`"${TableName.PkiCertificateInstallation}"."locationDetails"->>? ILIKE ?`, [
              field,
              `%${sanitizedSearch}%`
            ]);
          });
        });
      }

      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const result = await query.count("*").first();
      return parseInt(String((result as { count?: string | number })?.count || "0"), 10);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count PKI certificate installations by project ID" });
    }
  };

  const findByIdWithCertificates = async (id: string, { tx }: { tx?: Knex } = {}) => {
    try {
      const knex = tx || db.replicaNode();

      const installation = (await knex(TableName.PkiCertificateInstallation)
        .select(selectAllTableCols(TableName.PkiCertificateInstallation))
        .select(
          knex.raw(`(?) as "discoveryName"`, [
            knex(TableName.PkiDiscoveryInstallation)
              .select(`${TableName.PkiDiscoveryConfig}.name`)
              .join(
                TableName.PkiDiscoveryConfig,
                `${TableName.PkiDiscoveryInstallation}.discoveryId`,
                `${TableName.PkiDiscoveryConfig}.id`
              )
              .where(
                `${TableName.PkiDiscoveryInstallation}.installationId`,
                knex.ref(`${TableName.PkiCertificateInstallation}.id`)
              )
              .orderBy(`${TableName.PkiDiscoveryInstallation}.lastScannedAt`, "desc")
              .limit(1)
          ])
        )
        .where(`${TableName.PkiCertificateInstallation}.id`, id)
        .first()) as (TPkiCertificateInstallations & { discoveryName: string | null }) | undefined;

      if (!installation) return null;

      const certLinks = await (tx || db.replicaNode())(TableName.PkiCertificateInstallationCert)
        .select(
          selectAllTableCols(TableName.PkiCertificateInstallationCert),
          `${TableName.Certificate}.commonName`,
          `${TableName.Certificate}.serialNumber`,
          `${TableName.Certificate}.notBefore`,
          `${TableName.Certificate}.notAfter`,
          `${TableName.Certificate}.status`,
          `${TableName.Certificate}.deletedAt`,
          `${TableName.Certificate}.friendlyName`,
          `${TableName.Certificate}.fingerprintSha256`,
          `${TableName.Certificate}.subjectOrganization`,
          `${TableName.Certificate}.subjectOrganizationalUnit`,
          `${TableName.Certificate}.subjectCountry`,
          `${TableName.Certificate}.subjectState`,
          `${TableName.Certificate}.subjectLocality`
        )
        .join(
          TableName.Certificate,
          `${TableName.PkiCertificateInstallationCert}.certificateId`,
          `${TableName.Certificate}.id`
        )
        .where(`${TableName.PkiCertificateInstallationCert}.installationId`, id)
        .orderBy(`${TableName.PkiCertificateInstallationCert}.lastSeenAt`, "desc");

      return {
        ...installation,
        certificates: certLinks
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI certificate installation by ID with certificates" });
    }
  };

  const findByCertificateId = async (certificateId: string, { tx }: { tx?: Knex } = {}) => {
    try {
      const knex = tx || db.replicaNode();

      const docs = await knex(TableName.PkiCertificateInstallation)
        .select(selectAllTableCols(TableName.PkiCertificateInstallation))
        .join(
          TableName.PkiCertificateInstallationCert,
          `${TableName.PkiCertificateInstallation}.id`,
          `${TableName.PkiCertificateInstallationCert}.installationId`
        )
        .where(`${TableName.PkiCertificateInstallationCert}.certificateId`, certificateId)
        .orderBy(`${TableName.PkiCertificateInstallation}.lastSeenAt`, "desc");

      return docs as TPkiCertificateInstallations[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI certificate installations by certificate ID" });
    }
  };

  const findByFingerprint = async (
    projectId: string,
    locationFingerprint: string,
    tx?: Knex
  ): Promise<TPkiCertificateInstallations | undefined> => {
    try {
      const doc = await (tx || db.replicaNode())<TPkiCertificateInstallations>(TableName.PkiCertificateInstallation)
        .where({ projectId, locationFingerprint })
        .first();

      return doc;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI certificate installation by fingerprint" });
    }
  };

  const findKeystoreCredentialsByHost = async (projectId: string, hostIdentifier: string, tx?: Knex) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.PkiCertificateInstallation)
        .select("id", "locationDetails", "locationFingerprint", "encryptedCredentials")
        .where({ projectId })
        .whereNotNull("encryptedCredentials")
        .whereRaw(`"locationDetails"->>'hostIdentifier' = ?`, [hostIdentifier])
        .orderBy("updatedAt", "desc");

      return docs as Pick<
        TPkiCertificateInstallations,
        "id" | "locationDetails" | "locationFingerprint" | "encryptedCredentials"
      >[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI keystore credentials by host" });
    }
  };

  const findKubernetesSecretsByCluster = async (projectId: string, clusterId: string, tx?: Knex) => {
    try {
      const knex = tx || db.replicaNode();
      return await knex(TableName.PkiCertificateInstallation)
        .select<{ id: string; namespace: string | null; secretName: string | null }[]>(
          "id",
          knex.raw(`"locationDetails"->>'namespace' as "namespace"`),
          knex.raw(`"locationDetails"->>'secretName' as "secretName"`)
        )
        .where({ projectId, locationType: PkiInstallationLocationType.KubernetesSecret })
        .whereRaw(`"locationDetails"->>'clusterId' = ?`, [clusterId]);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI Kubernetes secret installations by cluster" });
    }
  };

  const findAwsAcmInstallations = async (projectId: string, accountId: string, region: string, tx?: Knex) => {
    try {
      const knex = tx || db.replicaNode();
      return await knex(TableName.PkiCertificateInstallation)
        .select<{ id: string; arn: string | null }[]>("id", knex.raw(`"locationDetails"->>'arn' as "arn"`))
        .where({ projectId, locationType: PkiInstallationLocationType.Cloud })
        .whereRaw(`"locationDetails"->>'kind' in (?, ?)`, [
          PkiCloudLocationKind.AwsAcmCertificate,
          PkiCloudLocationKind.AwsResource
        ])
        .whereRaw(`"locationDetails"->>'accountId' = ?`, [accountId])
        .whereRaw(`"locationDetails"->>'region' = ?`, [region]);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find PKI AWS Certificate Manager installations by account and region" });
    }
  };

  const findLinkedCertificates = async (projectId: string, locationFingerprint: string, tx?: Knex) => {
    try {
      return await (tx || db.replicaNode())(TableName.PkiCertificateInstallation)
        .join(
          TableName.PkiCertificateInstallationCert,
          `${TableName.PkiCertificateInstallation}.id`,
          `${TableName.PkiCertificateInstallationCert}.installationId`
        )
        .join(
          TableName.Certificate,
          `${TableName.PkiCertificateInstallationCert}.certificateId`,
          `${TableName.Certificate}.id`
        )
        .where({
          [`${TableName.PkiCertificateInstallation}.projectId` as "projectId"]: projectId,
          [`${TableName.PkiCertificateInstallation}.locationFingerprint` as "locationFingerprint"]: locationFingerprint
        })
        .select<{ id: string; serialNumber: string }[]>(
          `${TableName.Certificate}.id`,
          `${TableName.Certificate}.serialNumber`
        );
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificates linked to a PKI installation by fingerprint" });
    }
  };

  // Skips the row when a scan saw it after seenAt, checked against the row at update time, so a scan that finishes
  // late cannot overwrite a newer scan's read. Returns undefined when it skipped the row.
  const updateUnlessSeenAfter = async (
    id: string,
    seenAt: Date,
    data: Parameters<typeof pkiCertificateInstallationOrm.updateById>[1],
    tx?: Knex
  ) => {
    try {
      const [row] = await (tx || db)(TableName.PkiCertificateInstallation)
        .where({ id })
        .where("lastSeenAt", "<=", seenAt)
        .update(data)
        .returning("*");
      return row as Awaited<ReturnType<typeof pkiCertificateInstallationOrm.updateById>> | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Update PKI certificate installation unless seen later" });
    }
  };

  // lastSeenBefore skips a row that a later scan saw, checked against the row at delete time.
  const deleteByIds = async (
    projectId: string,
    ids: string[],
    {
      lastSeenBefore,
      removableInBatch,
      onBatchDeleted
    }: {
      lastSeenBefore?: Date;
      // Runs in each batch's transaction, before its delete, and returns the IDs in the batch that may be deleted.
      removableInBatch?: (batchIds: string[], tx: Knex) => Promise<string[]>;
      // Each batch commits on its own, so a caller that records deletions gets every batch that committed, even when a
      // later batch fails.
      onBatchDeleted?: (rows: Pick<TPkiCertificateInstallations, "id" | "name">[]) => Promise<void>;
    } = {}
  ) => {
    try {
      const deleted: Pick<TPkiCertificateInstallations, "id" | "name">[] = [];
      for (let start = 0; start < ids.length; start += DELETE_BATCH_SIZE) {
        // eslint-disable-next-line no-await-in-loop
        const rows = await db.transaction(async (tx) => {
          const batchIds = ids.slice(start, start + DELETE_BATCH_SIZE);
          const removable = removableInBatch ? await removableInBatch(batchIds, tx) : batchIds;
          if (removable.length === 0) return [];
          return (await tx(TableName.PkiCertificateInstallation)
            .where({ projectId })
            .whereIn("id", removable)
            .modify((query) => {
              if (lastSeenBefore) void query.where("lastSeenAt", "<", lastSeenBefore);
            })
            .delete()
            .returning(["id", "name"])) as Pick<TPkiCertificateInstallations, "id" | "name">[];
        });
        deleted.push(...rows);
        // eslint-disable-next-line no-await-in-loop
        if (onBatchDeleted) await onBatchDeleted(rows);
      }
      return deleted;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete PKI certificate installations by IDs" });
    }
  };

  const primaryNode = () => db.primaryNode();

  return {
    ...pkiCertificateInstallationOrm,
    primaryNode,
    findKubernetesSecretsByCluster,
    findAwsAcmInstallations,
    findLinkedCertificates,
    updateUnlessSeenAfter,
    deleteByIds,
    findKeystoreCredentialsByHost,
    findByProjectId,
    countByProjectId,
    findByIdWithCertificates,
    findByCertificateId,
    findByFingerprint
  };
};
