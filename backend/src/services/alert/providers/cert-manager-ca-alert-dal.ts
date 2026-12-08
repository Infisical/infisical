import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { CERT_MANAGER_CA_RESOURCE_TYPE } from "@app/services/certificate-authority/ca-alert-events";

import { findAlertIdsTargetingOnlyForUpdate } from "./cert-manager-alert-dal-fns";
import {
  scanExpiringCertificates,
  TExpiringCertificatesScan,
  TExpiringTargetColumns
} from "./cert-manager-expiring-certificates-fns";

export type TCertManagerCaAlertDALFactory = ReturnType<typeof certManagerCaAlertDALFactory>;

export type TCaAlertCertificate = {
  id: string;
  certificateId: string;
  name: string;
  status: string;
  type: string;
  commonName: string;
  serialNumber: string | null;
  notBefore: Date;
  notAfter: Date;
};

const CA_COLUMNS: TExpiringTargetColumns = {
  // Keyed by the CA's current certificate, not the CA, so a CA that gets a new certificate is alerted on it without
  // waiting out the repeat window of the one it replaced.
  id: { table: TableName.InternalCertificateAuthority, column: "activeCaCertId" },
  notAfter: { table: TableName.InternalCertificateAuthority, column: "notAfter" },
  // Not filtered by status: a CA's status can be set to pending-certificate while it still has a certificate, and a
  // CA with no certificate has a null notAfter, which the expiry window already excludes.
  whereLive: (query) => query
};

export const certManagerCaAlertDALFactory = (db: TDbClient) => {
  const $selectInternalCas = (reader: Knex, projectId: string) =>
    reader(TableName.CertificateAuthority)
      .join(
        TableName.InternalCertificateAuthority,
        `${TableName.InternalCertificateAuthority}.caId`,
        `${TableName.CertificateAuthority}.id`
      )
      .where(`${TableName.CertificateAuthority}.projectId`, projectId);

  const findExpiringCas = async (
    scope: { projectId: string; caIds?: string[] } & TExpiringCertificatesScan,
    tx?: Knex
  ): Promise<TCaAlertCertificate[]> => {
    try {
      const reader = tx || db.replicaNode();
      return await scanExpiringCertificates<TCaAlertCertificate>(
        reader,
        () =>
          $selectInternalCas(reader, scope.projectId)
            .modify((query) => {
              if (scope.caIds?.length) void query.whereIn(`${TableName.CertificateAuthority}.id`, scope.caIds);
            })
            .select(
              `${TableName.CertificateAuthority}.id`,
              `${TableName.CertificateAuthority}.name`,
              `${TableName.CertificateAuthority}.status`,
              `${TableName.InternalCertificateAuthority}.activeCaCertId as certificateId`,
              `${TableName.InternalCertificateAuthority}.type`,
              `${TableName.InternalCertificateAuthority}.commonName`,
              `${TableName.InternalCertificateAuthority}.serialNumber`,
              `${TableName.InternalCertificateAuthority}.notBefore`,
              `${TableName.InternalCertificateAuthority}.notAfter`
            ),
        scope,
        CA_COLUMNS
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "FindExpiringCas" });
    }
  };

  const findProjectInternalCaIds = async (projectId: string, caIds: string[], tx?: Knex) => {
    try {
      return (await $selectInternalCas(tx || db, projectId)
        .whereIn(`${TableName.CertificateAuthority}.id`, caIds)
        .pluck(`${TableName.CertificateAuthority}.id`)) as string[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectInternalCaIds" });
    }
  };

  const findCaNamesByIds = async (projectId: string, caIds: string[]) => {
    if (caIds.length === 0) return [];
    try {
      return (await db
        .replicaNode()(TableName.CertificateAuthority)
        .where({ projectId })
        .whereIn("id", caIds)
        .select("id", "name")) as { id: string; name: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindCaNamesByIds" });
    }
  };

  const findAlertIdsTargetingOnlyCaForUpdate = async (
    { projectId, caId }: { projectId: string; caId: string },
    tx: Knex
  ): Promise<string[]> => {
    try {
      return await findAlertIdsTargetingOnlyForUpdate(tx, {
        resourceType: CERT_MANAGER_CA_RESOURCE_TYPE,
        projectId,
        field: "caIds",
        liveTable: TableName.CertificateAuthority,
        id: caId
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "FindAlertIdsTargetingOnlyCaForUpdate" });
    }
  };

  return { findExpiringCas, findProjectInternalCaIds, findCaNamesByIds, findAlertIdsTargetingOnlyCaForUpdate };
};
