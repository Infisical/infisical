import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { CaStatus } from "@app/services/certificate-authority/certificate-authority-enums";

import {
  scanExpiringCertificates,
  TExpiringCertificatesScan,
  TExpiringTargetColumns
} from "./cert-manager-expiring-certificates-fns";

export type TCertManagerCaAlertDALFactory = ReturnType<typeof certManagerCaAlertDALFactory>;

export type TCaAlertCertificate = {
  id: string;
  name: string;
  status: string;
  type: string;
  commonName: string;
  serialNumber: string | null;
  notBefore: Date;
  notAfter: Date;
};

// A CA waiting for its certificate has no expiry yet, so only active and disabled CAs are scanned.
const ALERTABLE_CA_STATUSES = [CaStatus.ACTIVE, CaStatus.DISABLED];

const CA_COLUMNS: TExpiringTargetColumns = {
  id: { table: TableName.CertificateAuthority, column: "id" },
  notAfter: { table: TableName.InternalCertificateAuthority, column: "notAfter" },
  whereLive: (query) => query.whereIn(`${TableName.CertificateAuthority}.status`, ALERTABLE_CA_STATUSES)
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

  return { findExpiringCas, findProjectInternalCaIds, findCaNamesByIds };
};
