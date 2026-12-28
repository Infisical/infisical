import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TPkiSigners, TPkiSignersUpdate } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify, selectAllTableCols } from "@app/lib/knex";
import { OrderByDirection } from "@app/lib/types";
import { CaStatus, CaType } from "@app/services/certificate-authority/certificate-authority-enums";

import { SignerIssuanceJobStatus, SignerOrderBy, SignerStatus } from "./signer-enums";

export type TSignerWithCertificate = TPkiSigners & {
  certificateCommonName: string | null;
  certificateSerialNumber: string | null;
  certificateNotAfter: Date | null;
  certificateNotBefore: Date | null;
  certificateKeyAlgorithm: string | null;
  certificateKeySource: string | null;
  certificateHsmConnectorId: string | null;
  certificateHsmKeyLabel: string | null;
  certificateExternalMetadata: unknown;
  certificateStatus: string | null;
  certificateCaId: string | null;
  caType: CaType | null;
  signerCaName?: string | null;
  signerCaStatus?: CaStatus | null;
  signerCaType?: CaType | null;
  approvalPolicyName: string | null;
  hasOpenCertificateRequest: boolean;
};

export type TSignerWithCertificateSummary = TPkiSigners & {
  certificateCommonName: string | null;
  certificateSerialNumber: string | null;
  certificateNotAfter: Date | null;
  certificateStatus: string | null;
  approvalPolicyName: string | null;
  hasOpenCertificateRequest: boolean;
};

const SIGNER_ORDER_BY_COLUMN: Record<SignerOrderBy, string> = {
  [SignerOrderBy.Name]: `${TableName.PkiSigners}.name`,
  [SignerOrderBy.CertificateNotAfter]: `${TableName.Certificate}.notAfter`,
  [SignerOrderBy.LastSignedAt]: `${TableName.PkiSigners}.lastSignedAt`,
  [SignerOrderBy.CreatedAt]: `${TableName.PkiSigners}.createdAt`
};

export type TSignerDALFactory = ReturnType<typeof signerDALFactory>;

export const signerDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.PkiSigners);

  const selectHasOpenCertificateRequest = () =>
    db.raw(`exists (select 1 from ?? where ??.?? = ??.?? and ??.?? = ?) as "hasOpenCertificateRequest"`, [
      TableName.PkiSignerCertificateIssuanceJobs,
      TableName.PkiSignerCertificateIssuanceJobs,
      "signerId",
      TableName.PkiSigners,
      "id",
      TableName.PkiSignerCertificateIssuanceJobs,
      "status",
      SignerIssuanceJobStatus.Pending
    ]);

  const findByIdWithCertificate = async (
    signerId: string,
    tx?: Knex
  ): Promise<(TSignerWithCertificate & { ownerOrgId: string }) | undefined> => {
    try {
      const result = (await (tx || db.replicaNode())(TableName.PkiSigners)
        .join(TableName.Project, `${TableName.PkiSigners}.projectId`, `${TableName.Project}.id`)
        .leftJoin(TableName.Certificate, `${TableName.PkiSigners}.certificateId`, `${TableName.Certificate}.id`)
        .leftJoin(
          TableName.ApprovalPolicies,
          `${TableName.PkiSigners}.approvalPolicyId`,
          `${TableName.ApprovalPolicies}.id`
        )
        .leftJoin(TableName.CertificateAuthority, (join) => {
          void join
            .on(`${TableName.Certificate}.caId`, "=", `${TableName.CertificateAuthority}.id`)
            .orOn((signerCaJoin) => {
              void signerCaJoin
                .onNull(`${TableName.PkiSigners}.certificateId`)
                .andOn(`${TableName.PkiSigners}.caId`, "=", `${TableName.CertificateAuthority}.id`);
            });
        })
        .leftJoin(
          TableName.ExternalCertificateAuthority,
          `${TableName.ExternalCertificateAuthority}.caId`,
          `${TableName.CertificateAuthority}.id`
        )
        .leftJoin(`${TableName.CertificateAuthority} as signerCa`, `${TableName.PkiSigners}.caId`, "signerCa.id")
        .leftJoin(
          `${TableName.ExternalCertificateAuthority} as signerExternalCa`,
          "signerExternalCa.caId",
          "signerCa.id"
        )
        .select(selectAllTableCols(TableName.PkiSigners))
        .select(
          db.raw("CASE WHEN ?? IS NULL THEN NULL ELSE COALESCE(??, ?) END AS ??", [
            `${TableName.CertificateAuthority}.id`,
            `${TableName.ExternalCertificateAuthority}.type`,
            CaType.INTERNAL,
            "caType"
          ]),
          db.ref("commonName").withSchema(TableName.Certificate).as("certificateCommonName"),
          db.ref("serialNumber").withSchema(TableName.Certificate).as("certificateSerialNumber"),
          db.ref("notAfter").withSchema(TableName.Certificate).as("certificateNotAfter"),
          db.ref("notBefore").withSchema(TableName.Certificate).as("certificateNotBefore"),
          db.ref("keyAlgorithm").withSchema(TableName.Certificate).as("certificateKeyAlgorithm"),
          db.ref("keySource").withSchema(TableName.Certificate).as("certificateKeySource"),
          db.ref("hsmConnectorId").withSchema(TableName.Certificate).as("certificateHsmConnectorId"),
          db.ref("hsmKeyLabel").withSchema(TableName.Certificate).as("certificateHsmKeyLabel"),
          db.ref("externalMetadata").withSchema(TableName.Certificate).as("certificateExternalMetadata"),
          db.ref("status").withSchema(TableName.Certificate).as("certificateStatus"),
          db.ref("caId").withSchema(TableName.Certificate).as("certificateCaId"),
          db.ref("name").withSchema("signerCa").as("signerCaName"),
          db.ref("status").withSchema("signerCa").as("signerCaStatus"),
          db.raw("CASE WHEN ?? IS NULL THEN NULL ELSE COALESCE(??, ?) END AS ??", [
            "signerCa.id",
            "signerExternalCa.type",
            CaType.INTERNAL,
            "signerCaType"
          ]),
          db.ref("name").withSchema(TableName.ApprovalPolicies).as("approvalPolicyName"),
          db.ref("orgId").withSchema(TableName.Project).as("ownerOrgId"),
          selectHasOpenCertificateRequest()
        )
        .where(`${TableName.PkiSigners}.id`, signerId)
        .first()) as (TSignerWithCertificate & { ownerOrgId: string }) | undefined;

      return result;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSignerByIdWithCertificate" });
    }
  };

  const findByProjectId = async (
    projectId: string,
    {
      offset = 0,
      limit = 25,
      search,
      signerIds,
      orderBy = SignerOrderBy.CreatedAt,
      orderDirection = OrderByDirection.DESC
    }: {
      offset?: number;
      limit?: number;
      search?: string;
      signerIds?: string[];
      orderBy?: SignerOrderBy;
      orderDirection?: OrderByDirection;
    },
    tx?: Knex
  ) => {
    try {
      let query: Knex.QueryBuilder = (tx || db.replicaNode())(TableName.PkiSigners)
        .leftJoin(TableName.Certificate, `${TableName.PkiSigners}.certificateId`, `${TableName.Certificate}.id`)
        .leftJoin(
          TableName.ApprovalPolicies,
          `${TableName.PkiSigners}.approvalPolicyId`,
          `${TableName.ApprovalPolicies}.id`
        )
        .select(selectAllTableCols(TableName.PkiSigners))
        .select(
          db.ref("commonName").withSchema(TableName.Certificate).as("certificateCommonName"),
          db.ref("serialNumber").withSchema(TableName.Certificate).as("certificateSerialNumber"),
          db.ref("notAfter").withSchema(TableName.Certificate).as("certificateNotAfter"),
          db.ref("status").withSchema(TableName.Certificate).as("certificateStatus"),
          db.ref("name").withSchema(TableName.ApprovalPolicies).as("approvalPolicyName"),
          selectHasOpenCertificateRequest()
        )
        .where(`${TableName.PkiSigners}.projectId`, projectId);

      if (signerIds) {
        query = query.whereIn(`${TableName.PkiSigners}.id`, signerIds);
      }

      if (search) {
        const sanitizedSearch = `%${sanitizeSqlLikeString(search)}%`;
        query = query.where((qb) => {
          void qb
            .whereILike(`${TableName.PkiSigners}.name`, sanitizedSearch)
            .orWhereILike(`${TableName.Certificate}.commonName`, sanitizedSearch);
        });
      }

      return (await query
        .orderBy(SIGNER_ORDER_BY_COLUMN[orderBy], orderDirection, "last")
        .orderBy(`${TableName.PkiSigners}.id`, orderDirection)
        .offset(offset)
        .limit(limit)) as TSignerWithCertificateSummary[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSignersByProjectId" });
    }
  };

  const findNamesByProjectId = async (projectId: string, signerIds?: string[], tx?: Knex) => {
    try {
      let query = (tx || db.replicaNode())(TableName.PkiSigners)
        .where(`${TableName.PkiSigners}.projectId`, projectId)
        .select(db.ref("id").withSchema(TableName.PkiSigners), db.ref("name").withSchema(TableName.PkiSigners));

      if (signerIds) {
        query = query.whereIn(`${TableName.PkiSigners}.id`, signerIds);
      }

      return (await query) as { id: string; name: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSignerNamesByProjectId" });
    }
  };

  const countByProjectId = async (projectId: string, search?: string, signerIds?: string[], tx?: Knex) => {
    try {
      let query: Knex.QueryBuilder = (tx || db.replicaNode())(TableName.PkiSigners).where(
        `${TableName.PkiSigners}.projectId`,
        projectId
      );

      if (signerIds) {
        query = query.whereIn(`${TableName.PkiSigners}.id`, signerIds);
      }

      if (search) {
        const sanitizedSearch = `%${sanitizeSqlLikeString(search)}%`;
        query = query
          .leftJoin(TableName.Certificate, `${TableName.PkiSigners}.certificateId`, `${TableName.Certificate}.id`)
          .where((qb) => {
            void qb
              .whereILike(`${TableName.PkiSigners}.name`, sanitizedSearch)
              .orWhereILike(`${TableName.Certificate}.commonName`, sanitizedSearch);
          });
      }

      const countResult = (await query.count("* as count")) as { count: string | number }[];
      return Number(countResult[0].count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountSignersByProjectId" });
    }
  };

  const findByStatusWithCertificate = async (status: string, tx?: Knex): Promise<TSignerWithCertificate[]> => {
    try {
      const result = await (tx || db.replicaNode())(TableName.PkiSigners)
        .leftJoin(TableName.Certificate, `${TableName.PkiSigners}.certificateId`, `${TableName.Certificate}.id`)
        .leftJoin(
          TableName.ApprovalPolicies,
          `${TableName.PkiSigners}.approvalPolicyId`,
          `${TableName.ApprovalPolicies}.id`
        )
        .select(selectAllTableCols(TableName.PkiSigners))
        .select(
          db.ref("commonName").withSchema(TableName.Certificate).as("certificateCommonName"),
          db.ref("serialNumber").withSchema(TableName.Certificate).as("certificateSerialNumber"),
          db.ref("notAfter").withSchema(TableName.Certificate).as("certificateNotAfter"),
          db.ref("notBefore").withSchema(TableName.Certificate).as("certificateNotBefore"),
          db.ref("keyAlgorithm").withSchema(TableName.Certificate).as("certificateKeyAlgorithm"),
          db.ref("keySource").withSchema(TableName.Certificate).as("certificateKeySource"),
          db.ref("hsmConnectorId").withSchema(TableName.Certificate).as("certificateHsmConnectorId"),
          db.ref("hsmKeyLabel").withSchema(TableName.Certificate).as("certificateHsmKeyLabel"),
          db.ref("externalMetadata").withSchema(TableName.Certificate).as("certificateExternalMetadata"),
          db.ref("status").withSchema(TableName.Certificate).as("certificateStatus"),
          db.ref("caId").withSchema(TableName.Certificate).as("certificateCaId"),
          db.ref("name").withSchema(TableName.ApprovalPolicies).as("approvalPolicyName")
        )
        .where(`${TableName.PkiSigners}.status`, status);

      return result as TSignerWithCertificate[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSignersByStatusWithCertificate" });
    }
  };

  const findByIdWithOwnerOrgId = async (
    signerId: string,
    tx?: Knex
  ): Promise<(TPkiSigners & { ownerOrgId: string }) | undefined> => {
    try {
      return (await (tx || db.replicaNode())(TableName.PkiSigners)
        .join(TableName.Project, `${TableName.PkiSigners}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.PkiSigners}.id`, signerId)
        .select(selectAllTableCols(TableName.PkiSigners))
        .select(db.ref("orgId").withSchema(TableName.Project).as("ownerOrgId"))
        .first()) as (TPkiSigners & { ownerOrgId: string }) | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSignerByIdWithOwnerOrgId" });
    }
  };

  const findByIdForUpdate = async (signerId: string, tx: Knex): Promise<TPkiSigners | undefined> => {
    try {
      return (await tx(TableName.PkiSigners).where({ id: signerId }).forUpdate().first()) as TPkiSigners | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSignerByIdForUpdate" });
    }
  };

  const updateUnlessRevoked = async (
    id: string,
    data: TPkiSignersUpdate,
    tx?: Knex
  ): Promise<TPkiSigners | undefined> => {
    try {
      const [updated] = (await (tx || db)(TableName.PkiSigners)
        .where({ id })
        .whereNotIn("status", [SignerStatus.Revoked, SignerStatus.RevocationPending])
        .update({ ...data, updatedAt: new Date() } as Record<string, unknown>)
        .returning("*")) as TPkiSigners[];
      return updated;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateSignerUnlessRevoked" });
    }
  };

  const findOneInOrgByCurrentHsmPublicKey = async (
    projectId: string,
    hsmPublicKeySpki: Buffer,
    excludeSignerId: string | undefined,
    tx?: Knex
  ): Promise<TPkiSigners | undefined> => {
    try {
      const conn = tx || db.replicaNode();
      let query = conn(TableName.PkiSigners)
        .join(TableName.Certificate, `${TableName.PkiSigners}.certificateId`, `${TableName.Certificate}.id`)
        .join(TableName.Project, `${TableName.PkiSigners}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, conn(TableName.Project).select("orgId").where("id", projectId))
        .where(`${TableName.Certificate}.hsmPublicKeySpki`, hsmPublicKeySpki)
        .select(selectAllTableCols(TableName.PkiSigners));
      if (excludeSignerId) {
        query = query.whereNot(`${TableName.PkiSigners}.id`, excludeSignerId);
      }
      return (await query.first()) as TPkiSigners | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSignerInOrgByCurrentHsmPublicKey" });
    }
  };

  return {
    ...orm,
    updateUnlessRevoked,
    findByIdWithCertificate,
    findByStatusWithCertificate,
    findByProjectId,
    findNamesByProjectId,
    countByProjectId,
    findOneInOrgByCurrentHsmPublicKey,
    findByIdForUpdate,
    findByIdWithOwnerOrgId
  };
};
