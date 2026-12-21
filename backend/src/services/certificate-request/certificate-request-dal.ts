import { Knex } from "knex";
import { v7 as uuidv7, validate as isUuid, version as uuidVersion } from "uuid";

import { TDbClient } from "@app/db";
import {
  TableName,
  TCertificateRequests,
  TCertificateRequestsInsert,
  TCertificateRequestsUpdate,
  TCertificates
} from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify, selectAllTableCols } from "@app/lib/knex";
import {
  applyProcessedPermissionRulesToQuery,
  type ProcessedPermissionRules
} from "@app/lib/knex/permission-filter-utils";
import { ApprovalRequestStatus } from "@app/services/approval-policy/approval-policy-enums";
import { certManagerProjectIdsInOrgTree } from "@app/services/cert-manager-instance/cert-manager-resource-limit-fns";
import { CaStatus } from "@app/services/certificate-authority/certificate-authority-enums";
import { CertStatus } from "@app/services/certificate/certificate-types";
import { applyMetadataFilter } from "@app/services/resource-metadata/resource-metadata-fns";

import { CertificateRequestStatus } from "./certificate-request-types";

const getCertificateRequestCreatedAtWindow = (id: string) => {
  if (!isUuid(id) || uuidVersion(id) !== 7) return undefined;
  const createdAtMs = parseInt(id.replaceAll("-", "").slice(0, 12), 16);
  return { from: new Date(createdAtMs), to: new Date(createdAtMs + 1) };
};

const whereCertificateRequestId = <TQuery extends Knex.QueryBuilder>(query: TQuery, id: string): TQuery => {
  void query.where(`${TableName.CertificateRequests}.id`, id);
  const window = getCertificateRequestCreatedAtWindow(id);
  if (window) {
    void query
      .where(`${TableName.CertificateRequests}.createdAt`, ">=", window.from)
      .where(`${TableName.CertificateRequests}.createdAt`, "<", window.to);
  }
  return query;
};

// The request that produced a certificate: the first one linked to it. Callers pick the columns and the connection.
export const originatingCertificateRequestQuery = (knex: Knex, certificateId: string) =>
  knex(TableName.CertificateRequests)
    .where(`${TableName.CertificateRequests}.certificateId`, certificateId)
    .orderBy(`${TableName.CertificateRequests}.createdAt`, "asc");

type TCertificateRequestWithCertificate = TCertificateRequests & {
  certificate: TCertificates | null;
  profileName: string | null;
};

const expandStatusFilter = (status: string): string[] => {
  if (status === CertificateRequestStatus.PENDING) {
    return [
      CertificateRequestStatus.PENDING,
      CertificateRequestStatus.PENDING_APPROVAL,
      CertificateRequestStatus.PENDING_VALIDATION
    ];
  }
  return [status];
};

type TCertificateRequestQueryResult = TCertificateRequests & {
  certId: string | null;
  certSerialNumber: string | null;
  certStatus: string | null;
  certDeletedAt: Date | null;
  profileName: string | null;
};

export type TCertificateRequestDALFactory = ReturnType<typeof certificateRequestDALFactory>;

export const certificateRequestDALFactory = (db: TDbClient) => {
  const certificateRequestOrm = ormify(db, TableName.CertificateRequests);

  const create = async (data: Omit<TCertificateRequestsInsert, "id"> & { createdAt?: Date }, tx?: Knex) => {
    const createdAt = data.createdAt ?? new Date();
    return certificateRequestOrm.create(
      { ...data, id: uuidv7({ msecs: createdAt.getTime() }), createdAt } as TCertificateRequestsInsert,
      tx
    );
  };

  const findById = async (id: string, tx?: Knex): Promise<TCertificateRequests> => {
    try {
      return (await whereCertificateRequestId((tx || db.replicaNode())(TableName.CertificateRequests), id).first(
        "*"
      )) as TCertificateRequests;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate request by ID" });
    }
  };

  const updateById = async (id: string, data: TCertificateRequestsUpdate, tx?: Knex): Promise<TCertificateRequests> => {
    try {
      const [updated] = (await whereCertificateRequestId((tx || db)(TableName.CertificateRequests), id)
        .update(data)
        .returning("*")) as TCertificateRequests[];
      return updated;
    } catch (error) {
      throw new DatabaseError({ error, name: "Update certificate request by ID" });
    }
  };

  const findByIdWithCertificate = async (id: string): Promise<TCertificateRequestWithCertificate | null> => {
    try {
      const result = (await whereCertificateRequestId(db(TableName.CertificateRequests), id)
        .leftJoin(
          TableName.Certificate,
          `${TableName.CertificateRequests}.certificateId`,
          `${TableName.Certificate}.id`
        )
        .leftJoin(
          TableName.PkiCertificateProfile,
          `${TableName.CertificateRequests}.profileId`,
          `${TableName.PkiCertificateProfile}.id`
        )
        .select(selectAllTableCols(TableName.CertificateRequests))
        .select(db.ref("slug").withSchema(TableName.PkiCertificateProfile).as("profileName"))
        .select(db.ref("id").withSchema(TableName.Certificate).as("certId"))
        .select(db.ref("serialNumber").withSchema(TableName.Certificate).as("certSerialNumber"))
        .select(db.ref("status").withSchema(TableName.Certificate).as("certStatus"))
        .select(db.ref("deletedAt").withSchema(TableName.Certificate).as("certDeletedAt"))
        .first()) as TCertificateRequestQueryResult | undefined;

      if (!result) return null;

      const { certId, certSerialNumber, certStatus, certDeletedAt, profileName, ...certificateRequestData } = result;

      const certificate: TCertificates | null = certId
        ? ({
            id: certId,
            serialNumber: certSerialNumber,
            status: certStatus,
            deletedAt: certDeletedAt
          } as TCertificates)
        : null;

      return {
        ...certificateRequestData,
        profileName: profileName || null,
        certificate
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate request by ID with certificate" });
    }
  };

  const findPendingByProjectId = async (projectId: string): Promise<TCertificateRequests[]> => {
    try {
      return (await db(TableName.CertificateRequests)
        .where({ projectId, status: "pending" })
        .orderBy("createdAt", "desc")) as TCertificateRequests[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find pending certificate requests by project ID" });
    }
  };

  const transitionFromPending = async (
    id: string,
    status: string,
    errorMessage?: string,
    tx?: Knex,
    {
      fromStatuses = [CertificateRequestStatus.PENDING, CertificateRequestStatus.PENDING_VALIDATION]
    }: { fromStatuses?: CertificateRequestStatus[] } = {}
  ): Promise<TCertificateRequests | null> => {
    try {
      const updateData: Partial<TCertificateRequests> = { status, pendingMessage: null };
      if (errorMessage !== undefined) {
        updateData.errorMessage = errorMessage;
      }
      if (status === CertificateRequestStatus.FAILED || status === CertificateRequestStatus.REJECTED) {
        updateData.encryptedPrivateKey = null;
      }
      const [updated] = await whereCertificateRequestId((tx || db)(TableName.CertificateRequests), id)
        .whereIn("status", fromStatuses)
        .update(updateData)
        .returning("*");
      return updated ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Transition certificate request from pending status" });
    }
  };

  const findByIdForUpdate = async (id: string, tx?: Knex): Promise<TCertificateRequests | undefined> => {
    try {
      return await whereCertificateRequestId((tx || db)(TableName.CertificateRequests), id)
        .forUpdate()
        .first();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate request by ID for update" });
    }
  };

  const updateMetadataIfPending = async (id: string, metadata: string, tx?: Knex): Promise<boolean> => {
    try {
      const updatedRows = await whereCertificateRequestId((tx || db)(TableName.CertificateRequests), id)
        .whereIn("status", [CertificateRequestStatus.PENDING, CertificateRequestStatus.PENDING_VALIDATION])
        .update({ metadata });
      return updatedRows > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "Update certificate request metadata" });
    }
  };

  const hasPendingValidationRequestsForCa = async (caId: string, tx?: Knex): Promise<boolean> => {
    try {
      const row = await (tx || db)(TableName.CertificateRequests)
        .where({ caId, status: CertificateRequestStatus.PENDING_VALIDATION })
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check pending validation certificate requests for CA" });
    }
  };

  const setPendingMessage = async (id: string, pendingMessage: string, tx?: Knex): Promise<void> => {
    try {
      await whereCertificateRequestId((tx || db)(TableName.CertificateRequests), id)
        .whereIn("status", [CertificateRequestStatus.PENDING, CertificateRequestStatus.PENDING_VALIDATION])
        .update({ pendingMessage });
    } catch (error) {
      throw new DatabaseError({ error, name: "Set certificate request pending message" });
    }
  };

  const saveExternalCaResumeState = async (
    id: string,
    {
      metadataPatch,
      encryptedPrivateKey,
      onlyIfMetadataPath
    }: {
      metadataPatch: Record<string, unknown>;
      encryptedPrivateKey?: Buffer;
      // The save happens only while the dotted path (such as "gcpCas.claimedBy") holds `is`, or is unset when `is` is
      // null, so a run can claim an order no other run holds, and release only a claim it still holds.
      onlyIfMetadataPath?: { path: string; is: string | null };
    }
  ): Promise<TCertificateRequests | null> => {
    const storedMetadata = `COALESCE(CASE WHEN "metadata" ~ '^\\s*\\{' THEN "metadata"::jsonb END, '{}'::jsonb)`;
    try {
      const pendingRequest = whereCertificateRequestId(db(TableName.CertificateRequests), id).where(
        "status",
        CertificateRequestStatus.PENDING
      );
      if (onlyIfMetadataPath) {
        const { path, is } = onlyIfMetadataPath;
        const storedValue = `(${storedMetadata} #>> string_to_array(?, '.'))`;
        void (is === null
          ? pendingRequest.whereRaw(`${storedValue} IS NULL`, [path])
          : pendingRequest.whereRaw(`${storedValue} = ?`, [path, is]));
      }
      const [updated] = await pendingRequest
        .update({
          metadata: db.raw(`(${storedMetadata} || ?::jsonb)::text`, [
            JSON.stringify(metadataPatch)
          ]) as unknown as string,
          ...(encryptedPrivateKey && { encryptedPrivateKey })
        })
        .returning("*");
      return updated ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Save external CA resume state on certificate request" });
    }
  };

  const transitionToPendingValidation = async (
    id: string,
    fields: Partial<TCertificateRequests>,
    tx?: Knex
  ): Promise<TCertificateRequests | null> => {
    try {
      const [updated] = await whereCertificateRequestId((tx || db)(TableName.CertificateRequests), id)
        .where("status", CertificateRequestStatus.PENDING)
        .update({ ...fields, status: CertificateRequestStatus.PENDING_VALIDATION })
        .returning("*");
      return updated ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Transition certificate request to pending validation" });
    }
  };

  const attachCertificate = async (
    id: string,
    certificateId: string,
    tx?: Knex
  ): Promise<TCertificateRequests | null> => {
    try {
      const [updated] = await whereCertificateRequestId((tx || db)(TableName.CertificateRequests), id)
        .whereIn("status", [
          CertificateRequestStatus.PENDING,
          CertificateRequestStatus.PENDING_VALIDATION,
          CertificateRequestStatus.ISSUED
        ])
        .update({
          certificateId,
          status: CertificateRequestStatus.ISSUED,
          pendingMessage: null,
          encryptedPrivateKey: null
        })
        .returning("*");
      return updated ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Attach certificate to request" });
    }
  };

  // Concurrent attaches serialize on the row, so exactly one of them gives the request its certificate. A request the
  // deprecated v3 routes create is already issued but has no certificate until its first attach, so it counts too; a
  // request that already has a certificate keeps it.
  const attachCertificateIfUnlinked = async (
    id: string,
    certificateId: string,
    tx?: Knex
  ): Promise<TCertificateRequests | null> => {
    try {
      const [updated] = await whereCertificateRequestId((tx || db)(TableName.CertificateRequests), id)
        .where((unlinked) => {
          void unlinked
            .whereIn("status", [CertificateRequestStatus.PENDING, CertificateRequestStatus.PENDING_VALIDATION])
            .orWhere((issuedWithoutCertificate) => {
              void issuedWithoutCertificate.where("status", CertificateRequestStatus.ISSUED).whereNull("certificateId");
            });
        })
        .update({
          certificateId,
          status: CertificateRequestStatus.ISSUED,
          pendingMessage: null,
          encryptedPrivateKey: null
        })
        .returning("*");
      return updated ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Attach certificate to request" });
    }
  };

  const findByProjectId = async (
    projectId: string,
    options: {
      offset?: number;
      limit?: number;
      search?: string;
      status?: string;
      fromDate?: Date;
      toDate?: Date;
      profileIds?: string[];
      applicationId?: string;
      metadataFilter?: Array<{ key: string; value?: string }>;
    } = {},
    processedRules?: ProcessedPermissionRules,
    tx?: Knex
  ): Promise<TCertificateRequests[]> => {
    try {
      const {
        offset = 0,
        limit = 20,
        search,
        status,
        fromDate,
        toDate,
        profileIds,
        applicationId,
        metadataFilter
      } = options;

      let query = (tx || db)(TableName.CertificateRequests)
        .leftJoin(
          TableName.PkiCertificateProfile,
          `${TableName.CertificateRequests}.profileId`,
          `${TableName.PkiCertificateProfile}.id`
        )
        .where(`${TableName.CertificateRequests}.projectId`, projectId);

      if (profileIds && profileIds.length > 0) {
        query = query.whereIn(`${TableName.CertificateRequests}.profileId`, profileIds);
      }

      if (applicationId) {
        query = query.where(`${TableName.CertificateRequests}.applicationId`, applicationId);
      }

      if (search) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call
        const sanitizedSearch = sanitizeSqlLikeString(search);
        query = query.where((builder) => {
          void builder
            .whereILike(`${TableName.CertificateRequests}.commonName`, `%${sanitizedSearch}%`)
            .orWhereRaw(`"${TableName.CertificateRequests}"."altNames"::text ILIKE ?`, [`%${sanitizedSearch}%`]);
        });
      }

      if (status) {
        query = query.whereIn(`${TableName.CertificateRequests}.status`, expandStatusFilter(status));
      }

      if (fromDate) {
        query = query.where(`${TableName.CertificateRequests}.createdAt`, ">=", fromDate);
      }

      if (toDate) {
        query = query.where(`${TableName.CertificateRequests}.createdAt`, "<=", toDate);
      }

      query = query
        .select(selectAllTableCols(TableName.CertificateRequests))
        .select(db.ref("slug").withSchema(TableName.PkiCertificateProfile).as("profileName"));

      if (metadataFilter && metadataFilter.length > 0) {
        query = applyMetadataFilter(query, metadataFilter, "certificateRequestId", TableName.CertificateRequests);
      }

      if (processedRules) {
        query = applyProcessedPermissionRulesToQuery(
          query,
          TableName.CertificateRequests,
          processedRules
        ) as typeof query;
      }

      const certificateRequests = await query.orderBy("createdAt", "desc").offset(offset).limit(limit);

      return certificateRequests;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate requests by project ID" });
    }
  };

  const countByProjectId = async (
    projectId: string,
    options: {
      search?: string;
      status?: string;
      fromDate?: Date;
      toDate?: Date;
      profileIds?: string[];
      applicationId?: string;
      metadataFilter?: Array<{ key: string; value?: string }>;
    } = {},
    processedRules?: ProcessedPermissionRules,
    tx?: Knex
  ): Promise<number> => {
    try {
      const { search, status, fromDate, toDate, profileIds, applicationId, metadataFilter } = options;

      let query = (tx || db)(TableName.CertificateRequests)
        .leftJoin(
          TableName.PkiCertificateProfile,
          `${TableName.CertificateRequests}.profileId`,
          `${TableName.PkiCertificateProfile}.id`
        )
        .where(`${TableName.CertificateRequests}.projectId`, projectId);
      if (profileIds && profileIds.length > 0) {
        query = query.whereIn(`${TableName.CertificateRequests}.profileId`, profileIds);
      }

      if (applicationId) {
        query = query.where(`${TableName.CertificateRequests}.applicationId`, applicationId);
      }

      if (search) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call
        const sanitizedSearch = sanitizeSqlLikeString(search);
        query = query.where((builder) => {
          void builder
            .whereILike(`${TableName.CertificateRequests}.commonName`, `%${sanitizedSearch}%`)
            .orWhereRaw(`"${TableName.CertificateRequests}"."altNames"::text ILIKE ?`, [`%${sanitizedSearch}%`]);
        });
      }

      if (status) {
        query = query.whereIn(`${TableName.CertificateRequests}.status`, expandStatusFilter(status));
      }

      if (fromDate) {
        query = query.where(`${TableName.CertificateRequests}.createdAt`, ">=", fromDate);
      }

      if (toDate) {
        query = query.where(`${TableName.CertificateRequests}.createdAt`, "<=", toDate);
      }

      if (metadataFilter && metadataFilter.length > 0) {
        query = applyMetadataFilter(query, metadataFilter, "certificateRequestId", TableName.CertificateRequests);
      }

      if (processedRules) {
        query = applyProcessedPermissionRulesToQuery(
          query,
          TableName.CertificateRequests,
          processedRules
        ) as typeof query;
      }

      const result = await query.count("*").first();
      const count = (result as unknown as Record<string, unknown>)?.count;
      return parseInt(String(count || "0"), 10);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count certificate requests by project ID" });
    }
  };

  const findByProjectIdWithCertificate = async (
    projectId: string,
    options: {
      offset?: number;
      limit?: number;
      search?: string;
      status?: string;
      fromDate?: Date;
      toDate?: Date;
      profileIds?: string[];
      applicationId?: string;
      sortBy?: string;
      sortOrder?: "asc" | "desc";
      metadataFilter?: Array<{ key: string; value?: string }>;
    } = {},
    processedRules?: ProcessedPermissionRules,
    tx?: Knex
  ): Promise<TCertificateRequestWithCertificate[]> => {
    try {
      const {
        offset = 0,
        limit = 20,
        search,
        status,
        fromDate,
        toDate,
        profileIds,
        applicationId,
        sortBy = "createdAt",
        sortOrder = "desc",
        metadataFilter
      } = options;

      let query: Knex.QueryBuilder = (tx || db)(TableName.CertificateRequests)
        .leftJoin(
          TableName.Certificate,
          `${TableName.CertificateRequests}.certificateId`,
          `${TableName.Certificate}.id`
        )
        .leftJoin(
          TableName.PkiCertificateProfile,
          `${TableName.CertificateRequests}.profileId`,
          `${TableName.PkiCertificateProfile}.id`
        );

      if (profileIds && profileIds.length > 0) {
        query = query.whereIn(`${TableName.CertificateRequests}.profileId`, profileIds);
      }

      if (applicationId) {
        query = query.where(`${TableName.CertificateRequests}.applicationId`, applicationId);
      }

      query = query
        .select(selectAllTableCols(TableName.CertificateRequests))
        .select(db.ref("slug").withSchema(TableName.PkiCertificateProfile).as("profileName"))
        .select(db.ref("id").withSchema(TableName.Certificate).as("certId"))
        .select(db.ref("serialNumber").withSchema(TableName.Certificate).as("certSerialNumber"))
        .select(db.ref("status").withSchema(TableName.Certificate).as("certStatus"))
        .select(db.ref("deletedAt").withSchema(TableName.Certificate).as("certDeletedAt"))
        .where(`${TableName.CertificateRequests}.projectId`, projectId);

      if (search) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call
        const sanitizedSearch = sanitizeSqlLikeString(search);
        query = query.where((builder) => {
          void builder
            .whereILike(`${TableName.CertificateRequests}.commonName`, `%${sanitizedSearch}%`)
            .orWhereRaw(`"${TableName.CertificateRequests}"."altNames"::text ILIKE ?`, [`%${sanitizedSearch}%`]);
        });
      }

      if (status) {
        query = query.whereIn(`${TableName.CertificateRequests}.status`, expandStatusFilter(status));
      }

      if (fromDate) {
        query = query.where(`${TableName.CertificateRequests}.createdAt`, ">=", fromDate);
      }

      if (toDate) {
        query = query.where(`${TableName.CertificateRequests}.createdAt`, "<=", toDate);
      }

      if (metadataFilter && metadataFilter.length > 0) {
        query = applyMetadataFilter(query, metadataFilter, "certificateRequestId", TableName.CertificateRequests);
      }

      if (processedRules) {
        query = applyProcessedPermissionRulesToQuery(query, TableName.CertificateRequests, processedRules);
      }

      const allowedSortColumns = ["createdAt", "updatedAt", "status", "commonName"];
      const safeSortBy = allowedSortColumns.includes(sortBy) ? sortBy : "createdAt";
      const safeSortOrder = sortOrder === "asc" || sortOrder === "desc" ? sortOrder : "desc";

      const results = (await query
        .orderBy(`${TableName.CertificateRequests}.${safeSortBy}`, safeSortOrder)
        .offset(offset)
        .limit(limit)) as TCertificateRequestQueryResult[];

      return results.map((row): TCertificateRequestWithCertificate => {
        const {
          certId,
          certSerialNumber,
          certStatus,
          certDeletedAt,
          profileName: rowProfileName,
          ...certificateRequestData
        } = row;

        const certificate: TCertificates | null = certId
          ? ({
              id: certId,
              serialNumber: certSerialNumber,
              status: certDeletedAt ? CertStatus.DELETED : certStatus
            } as TCertificates)
          : null;

        return {
          ...certificateRequestData,
          profileName: rowProfileName || null,
          certificate
        };
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate requests by project ID with certificates" });
    }
  };

  const markExpiredApprovalRequests = async (): Promise<number> => {
    try {
      const result = await db(TableName.CertificateRequests)
        .where("status", CertificateRequestStatus.PENDING_APPROVAL)
        .whereIn(
          "approvalRequestId",
          db.select("id").from(TableName.ApprovalRequests).where("status", ApprovalRequestStatus.Expired)
        )
        .update({ status: CertificateRequestStatus.REJECTED, errorMessage: "Approval request expired" });

      return result;
    } catch (error) {
      throw new DatabaseError({ error, name: "Mark certificate requests with expired approval" });
    }
  };

  const findPendingValidationByCaType = async (
    caType: string,
    options: { limit?: number; afterCreatedAt?: Date } = {}
  ): Promise<TCertificateRequests[]> => {
    try {
      const query = db(TableName.CertificateRequests)
        .join(
          TableName.CertificateAuthority,
          `${TableName.CertificateRequests}.caId`,
          `${TableName.CertificateAuthority}.id`
        )
        .join(
          TableName.ExternalCertificateAuthority,
          `${TableName.CertificateAuthority}.id`,
          `${TableName.ExternalCertificateAuthority}.caId`
        )
        .where(`${TableName.CertificateRequests}.status`, CertificateRequestStatus.PENDING_VALIDATION)
        .where(`${TableName.ExternalCertificateAuthority}.type`, caType)
        .where(`${TableName.CertificateAuthority}.status`, CaStatus.ACTIVE)
        .select(selectAllTableCols(TableName.CertificateRequests))
        .orderBy(`${TableName.CertificateRequests}.createdAt`, "asc");

      if (options.afterCreatedAt) {
        void query.where(`${TableName.CertificateRequests}.createdAt`, ">", options.afterCreatedAt);
      }
      if (options.limit) void query.limit(options.limit);

      return (await query) as TCertificateRequests[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find pending validation certificate requests by CA type" });
    }
  };

  type TCertificateRequester = Pick<
    TCertificateRequests,
    "requestedByActorType" | "requestedByActorId" | "requestedByActorName" | "requestedVia" | "enrollmentType"
  >;

  // Who asked for the certificate, read from the request that produced it.
  const findRequesterOfCertificate = async (
    certificateId: string,
    tx?: Knex
  ): Promise<TCertificateRequester | null> => {
    try {
      const row = (await originatingCertificateRequestQuery(tx || db.replicaNode(), certificateId)
        .select(
          `${TableName.CertificateRequests}.requestedByActorType`,
          `${TableName.CertificateRequests}.requestedByActorId`,
          `${TableName.CertificateRequests}.requestedByActorName`,
          `${TableName.CertificateRequests}.requestedVia`,
          `${TableName.CertificateRequests}.enrollmentType`
        )
        .first()) as TCertificateRequester | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find requester of certificate" });
    }
  };

  const findIdsByCertificateIds = async (certificateIds: string[], tx?: Knex): Promise<string[]> => {
    if (!certificateIds.length) return [];
    try {
      const rows = (await (tx || db.replicaNode())(TableName.CertificateRequests)
        .whereIn("certificateId", certificateIds)
        .select("id")) as { id: string }[];
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate request IDs by certificate IDs" });
    }
  };

  const countPendingInOrgTree = async (orgId: string, tx?: Knex) => {
    const conn = tx || db;
    const [result] = (await conn(TableName.CertificateRequests)
      .where((qb) => {
        void qb
          .where("status", CertificateRequestStatus.PENDING_VALIDATION)
          .orWhere((awaitingApproval) => {
            void awaitingApproval.where("status", CertificateRequestStatus.PENDING_APPROVAL).whereIn(
              "approvalRequestId",
              conn(TableName.ApprovalRequests)
                .select("id")
                .where("status", ApprovalRequestStatus.Pending)
                .where((open) => {
                  void open.whereNull("expiresAt").orWhere("expiresAt", ">", conn.fn.now());
                })
            );
          })
          .orWhere((pending) => {
            void pending.where("status", CertificateRequestStatus.PENDING).where((issuable) => {
              void issuable.whereNotNull("caId").orWhereNotNull("csr");
            });
          });
      })
      .whereIn("projectId", certManagerProjectIdsInOrgTree(conn, orgId))
      .count("id as count")) as unknown as [{ count: string }];
    return Number(result.count);
  };

  return {
    ...certificateRequestOrm,
    create,
    findById,
    updateById,
    findRequesterOfCertificate,
    countPendingInOrgTree,
    findIdsByCertificateIds,
    findByIdWithCertificate,
    findPendingByProjectId,
    findPendingValidationByCaType,
    transitionFromPending,
    findByIdForUpdate,
    updateMetadataIfPending,
    hasPendingValidationRequestsForCa,
    setPendingMessage,
    saveExternalCaResumeState,
    transitionToPendingValidation,
    attachCertificate,
    attachCertificateIfUnlinked,
    findByProjectId,
    countByProjectId,
    findByProjectIdWithCertificate,
    markExpiredApprovalRequests
  };
};
