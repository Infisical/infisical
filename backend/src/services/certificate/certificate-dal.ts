import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TCertificates, TCertificatesInsert } from "@app/db/schemas";
import { CertificateSource } from "@app/ee/services/pki-discovery/pki-discovery-types";
import { PQC_KEY_ALGORITHMS } from "@app/lib/crypto/pqc/pqc-utils";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify, selectAllTableCols } from "@app/lib/knex";
import { fillActivityPeriods, getActivityPeriodWindow, selectActivityPeriod } from "@app/lib/knex/activity-periods";
import {
  applyProcessedPermissionRulesToQuery,
  type ProcessedPermissionRules
} from "@app/lib/knex/permission-filter-utils";
import { OrderByDirection } from "@app/lib/types";
import { isUuidV4 } from "@app/lib/validator";
import {
  ApprovalPolicyType,
  ApprovalRequestStatus,
  CertRequestPolicyOperation
} from "@app/services/approval-policy/approval-policy-enums";
import { TCertificateActionPolicyType } from "@app/services/approval-policy/pki-approvers/certificate-action-policy-fns";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { caIssuesFromCsr } from "@app/services/certificate-authority/certificate-authority-maps";
import {
  CertSubjectAlternativeNameType,
  mapExtendedKeyUsageToLegacy,
  mapLegacyExtendedKeyUsageToStandard
} from "@app/services/certificate-common/certificate-constants";
import {
  buildCertificateQuotaKey,
  certificateHasWildcard
} from "@app/services/certificate-common/certificate-quota-key";
import { EnrollmentType } from "@app/services/certificate-profile/certificate-profile-types";
import { applyMetadataFilter } from "@app/services/resource-metadata/resource-metadata-fns";

import { originatingCertificateRequestQuery } from "../certificate-request/certificate-request-dal";
import { keySizeToAlgorithms, toMinimalSerialNumber } from "./certificate-fns";
import { CertStatus } from "./certificate-types";

export type TCertificateDALFactory = ReturnType<typeof certificateDALFactory>;

const CA_TYPES_WITHOUT_CSR_ISSUANCE = Object.values(CaType).filter((caType) => !caIssuesFromCsr(caType));

// Any status other than active, renewed and expired matches the stored column, as revoked does.
export const applyCertificateStatusFilter = (qb: Knex.QueryBuilder, status: string, now: Date) => {
  switch (status) {
    case CertStatus.ACTIVE:
      void qb
        .where(`${TableName.Certificate}.notAfter`, ">", now)
        .andWhere(`${TableName.Certificate}.status`, "!=", CertStatus.REVOKED)
        .whereNull(`${TableName.Certificate}.renewedByCertificateId`);
      break;
    case CertStatus.RENEWED:
      void qb
        .where(`${TableName.Certificate}.notAfter`, ">", now)
        .andWhere(`${TableName.Certificate}.status`, "!=", CertStatus.REVOKED)
        .whereNotNull(`${TableName.Certificate}.renewedByCertificateId`);
      break;
    case CertStatus.EXPIRED:
      void qb
        .where(`${TableName.Certificate}.notAfter`, "<=", now)
        .andWhere(`${TableName.Certificate}.status`, "!=", CertStatus.REVOKED);
      break;
    default:
      void qb.where(`${TableName.Certificate}.status`, status);
  }
};

const ORIGINATING_REQUEST_SUBQUERY = (column: string) => `(
  SELECT originating."${column}" FROM certificate_requests originating
  WHERE originating."certificateId" = certificates.id
  ORDER BY originating."createdAt" ASC LIMIT 1
)`;

// Whether renewal can reuse the key pair from a CSR Infisical holds, by the same rules renewal enforces:
// a CSR on the originating request or from import, an API-enrolled certificate (ACME, EST and SCEP
// clients renew themselves), and a profile CA that issues from a CSR. One definition, so responses, the
// auto-renewal toggle and the daily job can't disagree.
const buildCanRenewFromCsrCondition = (originatingCsr: string, originatingEnrollmentType: string) => `(
  (
    ${originatingCsr} IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM certificate_bodies body
      WHERE body."certId" = certificates.id AND body."importedCsr" IS NOT NULL
    )
  )
  AND COALESCE(${originatingEnrollmentType}, '${EnrollmentType.API}') = '${EnrollmentType.API}'
  AND EXISTS (
    SELECT 1 FROM pki_certificate_profiles profile
    LEFT JOIN external_certificate_authorities external_ca ON external_ca."caId" = profile."caId"
    WHERE profile.id = certificates."profileId"
      AND profile."caId" IS NOT NULL
      ${
        CA_TYPES_WITHOUT_CSR_ISSUANCE.length
          ? `AND (external_ca.type IS NULL OR external_ca.type NOT IN (${CA_TYPES_WITHOUT_CSR_ISSUANCE.map((caType) => `'${caType}'`).join(", ")}))`
          : ""
      }
  )
)`;

const CAN_RENEW_FROM_CSR_CONDITION = buildCanRenewFromCsrCondition(
  ORIGINATING_REQUEST_SUBQUERY("csr"),
  ORIGINATING_REQUEST_SUBQUERY("enrollmentType")
);

const CAN_RENEW_FROM_CSR_SELECT = `${CAN_RENEW_FROM_CSR_CONDITION} as "canRenewFromCsr"`;

const toLegacyExtendedKeyUsageForQuery = (usage: string): string => {
  try {
    return mapExtendedKeyUsageToLegacy(mapLegacyExtendedKeyUsageToStandard(usage));
  } catch {
    return usage;
  }
};

// certificate_requests is partitioned by createdAt and this lookup is by certificateId, so without a createdAt bound
// Postgres opens every partition, including the empty future ones, and each connection keeps their metadata until it
// closes. The bound has to arrive as a value: a column or now() is resolved only after every partition was opened.
const ORIGINATING_REQUEST_LATERAL_JOIN = `LEFT JOIN LATERAL (
  SELECT originating."csr", originating."enrollmentType" FROM certificate_requests originating
  WHERE originating."certificateId" = certificates.id AND originating."createdAt" <= ?
  ORDER BY originating."createdAt" ASC LIMIT 1
) originating_request ON true`;

// A request's createdAt comes from the clock of the pod that wrote it, which can run ahead of this one.
const ORIGINATING_REQUEST_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

const getOriginatingRequestLatestCreatedAt = () => new Date(Date.now() + ORIGINATING_REQUEST_CLOCK_SKEW_MS);

const INVENTORY_RENEWAL_SELECTS = [
  `${buildCanRenewFromCsrCondition('originating_request."csr"', 'originating_request."enrollmentType"')} as "canRenewFromCsr"`,
  `COALESCE(
    originating_request."enrollmentType",
    pki_certificate_profiles."enrollmentType",
    CASE
      WHEN certificates."caId" IS NULL AND certificates.source IN ('imported', 'discovered') THEN NULL
      ELSE '${EnrollmentType.API}'
    END
  ) as "enrollmentType"`,
  `COALESCE(originating_request."enrollmentType", '${EnrollmentType.API}') <> '${EnrollmentType.API}' as "isRenewedByClient"`
];

export type TOriginatingCertificateRequest = {
  exists: boolean;
  enrollmentType: string | null;
  csr: string | null;
  commonName: string | null;
  organization: string | null;
  organizationalUnit: string | null;
  country: string | null;
  state: string | null;
  locality: string | null;
  domainComponents: string | null;
  altNames: { type: CertSubjectAlternativeNameType; value: string }[] | null;
  keyUsages: string[] | null;
  extendedKeyUsages: string[] | null;
  customExtensions: unknown;
  keyAlgorithm: string | null;
  signatureAlgorithm: string | null;
};

const PENDING_RENEWAL_CERTIFICATE_ID = `"${TableName.ApprovalRequests}"."requestData"->'requestData'->'renewal'->>'certificateId'`;
const PENDING_RE_ENROLLMENT_CERTIFICATE_ID = `"${TableName.ApprovalRequests}"."requestData"->'requestData'->>'renewalOfCertificateId'`;

export const certificateDALFactory = (db: TDbClient) => {
  const certificateOrm = ormify(db, TableName.Certificate);

  // Every certificate insert funnels through here, so no site can forget these.
  // hasWildcard is passed only for a certificate holding names the row doesn't store (more than one CN).
  const create = async (
    data: Omit<TCertificatesInsert, "quotaKey" | "hasWildcard">,
    tx?: Knex,
    { hasWildcard }: { hasWildcard?: boolean } = {}
  ) =>
    certificateOrm.create(
      {
        ...data,
        quotaKey: buildCertificateQuotaKey({ commonName: data.commonName, altNames: data.altNames }),
        hasWildcard: hasWildcard ?? certificateHasWildcard({ commonName: data.commonName, altNames: data.altNames })
      },
      tx
    );

  const findLatestActiveCertForSubscriber = async ({ subscriberId }: { subscriberId: string }) => {
    try {
      const cert = await db
        .replicaNode()(TableName.Certificate)
        .where({ pkiSubscriberId: subscriberId, status: CertStatus.ACTIVE })
        .where("notAfter", ">", new Date())
        .whereNull("deletedAt")
        .orderBy("notBefore", "desc")
        .first();

      return cert;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find latest active certificate for subscriber" });
    }
  };

  const findAllActiveCertsForSubscriber = async ({ subscriberId }: { subscriberId: string }) => {
    try {
      const certs = await db
        .replicaNode()(TableName.Certificate)
        .where({ pkiSubscriberId: subscriberId, status: CertStatus.ACTIVE })
        .where("notAfter", ">", new Date())
        .whereNull("deletedAt")
        .orderBy("notBefore", "desc");

      return certs;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find all active certificates for subscriber" });
    }
  };

  const findActiveDigiCertCertsByOrderIds = async (caId: string, orderIds: number[]) => {
    if (orderIds.length === 0) return [];
    try {
      const stringIds = orderIds.map(String);
      const placeholders = stringIds.map(() => "?").join(", ");
      const certs = await db
        .replicaNode()(TableName.Certificate)
        .where({ caId, status: CertStatus.ACTIVE })
        .whereRaw(`"externalMetadata"->>'type' = ?`, ["digicert"])
        .whereRaw(`("externalMetadata"->>'orderId') IN (${placeholders})`, stringIds)
        .select("id", "commonName", "serialNumber", "projectId", "applicationId", "deletedAt");

      return certs;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find active DigiCert certs by order IDs" });
    }
  };

  const findScepCertsByValidationConnectionsAndSerials = async (
    validationConnectionIds: string[],
    serialNumbers: string[]
  ) => {
    if (serialNumbers.length === 0 || validationConnectionIds.length === 0) return [];
    try {
      const certs = await db
        .primaryNode()(TableName.Certificate)
        .join(
          TableName.CertificateRequests,
          `${TableName.CertificateRequests}.certificateId`,
          `${TableName.Certificate}.id`
        )
        .leftJoin(TableName.PkiApplicationProfile, (join) => {
          join
            .on(`${TableName.PkiApplicationProfile}.applicationId`, `${TableName.Certificate}.applicationId`)
            .andOn(`${TableName.PkiApplicationProfile}.profileId`, `${TableName.Certificate}.profileId`);
        })
        .leftJoin(
          TableName.PkiCertificateProfile,
          `${TableName.PkiCertificateProfile}.id`,
          `${TableName.Certificate}.profileId`
        )
        .join(TableName.PkiScepEnrollmentConfig, (join) => {
          join
            .on(`${TableName.PkiScepEnrollmentConfig}.id`, `${TableName.PkiApplicationProfile}.scepConfigId`)
            .orOn(`${TableName.PkiScepEnrollmentConfig}.id`, `${TableName.PkiCertificateProfile}.scepConfigId`);
        })
        .where(`${TableName.CertificateRequests}.enrollmentType`, EnrollmentType.SCEP)
        .whereIn(`${TableName.PkiScepEnrollmentConfig}.validationConnectionId`, validationConnectionIds)
        .whereIn(`${TableName.Certificate}.serialNumber`, serialNumbers)
        .distinct(
          `${TableName.Certificate}.id`,
          `${TableName.Certificate}.serialNumber`,
          `${TableName.Certificate}.status`,
          `${TableName.Certificate}.projectId`,
          `${TableName.Certificate}.caId`,
          `${TableName.Certificate}.caCertId`
        );

      return certs as Pick<TCertificates, "id" | "serialNumber" | "status" | "projectId" | "caId" | "caCertId">[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find SCEP certs by validation connections and serial numbers" });
    }
  };

  const findActiveDigiCertCertsByCaId = async (caId: string) => {
    try {
      const certs = await db
        .replicaNode()(TableName.Certificate)
        .where({ caId, status: CertStatus.ACTIVE })
        .where("notAfter", ">", new Date())
        .whereRaw(`"externalMetadata"->>'type' = ?`, ["digicert"])
        .select("id", "commonName", "serialNumber", "projectId", "applicationId", "deletedAt", "externalMetadata");

      return certs;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find active DigiCert certificates by CA" });
    }
  };

  type TInventoryFilterParams = {
    friendlyName?: string;
    commonName?: string;
    search?: string;
    excludeFriendlyNameFromSearch?: boolean;
    status?: string | string[];
    includeDeleted?: boolean;
    profileIds?: string[];
    fromDate?: Date;
    toDate?: Date;
    metadataFilter?: Array<{ key: string; value?: string }>;
    extendedKeyUsage?: string;
    keyAlgorithm?: string | string[];
    excludeKeyAlgorithm?: string[];
    signatureAlgorithm?: string;
    keySizes?: number[];
    caIds?: string[];
    enrollmentTypes?: string[];
    source?: string | string[];
    notAfterFrom?: Date;
    notAfterTo?: Date;
    notBeforeFrom?: Date;
    notBeforeTo?: Date;
    applicationId?: string;
    applicationIds?: string[];
  };

  type TSyncEligibilityFilterParams = Omit<TInventoryFilterParams, "status">;

  type TPkiSyncMatchFilters = {
    profileIds?: string[];
    certificateOrderIds?: string[];
    metadata?: { key: string; value?: string }[];
  };

  type TMatchedSyncCertificate = {
    id: string;
    commonName: string;
    altNames?: string | null;
    serialNumber: string;
    notAfter: Date;
    orderId: string;
    profileName?: string | null;
  };

  // Must give each row the same status applyCertificateStatusFilter and applyInventoryFilters match it under.
  const CURRENT_STATUS_SQL = `CASE
    WHEN "${TableName.Certificate}"."deletedAt" IS NOT NULL THEN '${CertStatus.DELETED}'
    WHEN "${TableName.Certificate}"."status" = '${CertStatus.REVOKED}' THEN '${CertStatus.REVOKED}'
    WHEN "${TableName.Certificate}"."notAfter" <= ? THEN '${CertStatus.EXPIRED}'
    WHEN "${TableName.Certificate}"."renewedByCertificateId" IS NOT NULL THEN '${CertStatus.RENEWED}'
    ELSE '${CertStatus.ACTIVE}'
  END`;

  const applyInventoryFilters = (
    query: Knex.QueryBuilder,
    filters: TInventoryFilterParams,
    hasProfileJoin: boolean,
    statusAt: Date = new Date()
  ): Knex.QueryBuilder => {
    let q = query;

    if (filters.friendlyName) {
      const sanitizedValue = sanitizeSqlLikeString(filters.friendlyName);
      q = q.andWhere(`${TableName.Certificate}.friendlyName`, "like", `%${sanitizedValue}%`);
    }

    if (filters.commonName) {
      const sanitizedValue = sanitizeSqlLikeString(filters.commonName);
      q = q.andWhere(`${TableName.Certificate}.commonName`, "like", `%${sanitizedValue}%`);
    }

    if (filters.search) {
      const sanitizedValue = sanitizeSqlLikeString(filters.search);
      q = q.andWhere((qb: Knex.QueryBuilder) => {
        void qb
          .where(`${TableName.Certificate}.commonName`, "like", `%${sanitizedValue}%`)
          .orWhere(`${TableName.Certificate}.altNames`, "like", `%${sanitizedValue}%`)
          .orWhere(`${TableName.Certificate}.serialNumber`, "like", `%${sanitizedValue}%`);

        if (!filters.excludeFriendlyNameFromSearch) {
          void qb.orWhere(`${TableName.Certificate}.friendlyName`, "like", `%${sanitizedValue}%`);
        }

        if (isUuidV4(sanitizedValue)) {
          void qb.orWhere(`${TableName.Certificate}.id`, sanitizedValue);
        }
      });
    }

    if (!filters.status && !filters.includeDeleted) {
      q = q.whereNull(`${TableName.Certificate}.deletedAt`);
    }

    if (filters.status) {
      const now = statusAt;
      const statuses = Array.isArray(filters.status) ? filters.status : [filters.status];

      q = q.andWhere((qb: Knex.QueryBuilder) => {
        statuses.forEach((statusValue, index) => {
          const whereMethod = index === 0 ? "where" : "orWhere";

          if (statusValue === CertStatus.DELETED) {
            void qb[whereMethod]((innerQb: Knex.QueryBuilder) => {
              void innerQb.whereNotNull(`${TableName.Certificate}.deletedAt`);
            });
          } else {
            void qb[whereMethod]((innerQb: Knex.QueryBuilder) => {
              applyCertificateStatusFilter(innerQb, statusValue, now);
              void innerQb.whereNull(`${TableName.Certificate}.deletedAt`);
            });
          }
        });
      });
    }

    if (filters.fromDate) {
      q = q.andWhere(`${TableName.Certificate}.createdAt`, ">=", filters.fromDate);
    }

    if (filters.toDate) {
      q = q.andWhere(`${TableName.Certificate}.createdAt`, "<=", filters.toDate);
    }

    if (filters.profileIds) {
      q = q.whereIn(`${TableName.Certificate}.profileId`, filters.profileIds);
    }

    if (filters.metadataFilter && filters.metadataFilter.length > 0) {
      q = applyMetadataFilter(q, filters.metadataFilter, "certificateId", TableName.Certificate);
    }

    if (filters.extendedKeyUsage) {
      q = q.whereRaw(`"${TableName.Certificate}"."extendedKeyUsages" @> ARRAY[?]::text[]`, [
        toLegacyExtendedKeyUsageForQuery(filters.extendedKeyUsage)
      ]);
    }

    if (filters.keyAlgorithm) {
      if (Array.isArray(filters.keyAlgorithm)) {
        q = q.whereIn(`${TableName.Certificate}.keyAlgorithm`, filters.keyAlgorithm);
      } else {
        q = q.andWhere(`${TableName.Certificate}.keyAlgorithm`, filters.keyAlgorithm);
      }
    }

    if (filters.excludeKeyAlgorithm && filters.excludeKeyAlgorithm.length > 0) {
      const excluded = filters.excludeKeyAlgorithm;
      q = q.where((qb) => {
        void qb
          .whereNotIn(`${TableName.Certificate}.keyAlgorithm`, excluded)
          .orWhereNull(`${TableName.Certificate}.keyAlgorithm`);
      });
    }

    if (filters.signatureAlgorithm) {
      q = q.andWhere(`${TableName.Certificate}.signatureAlgorithm`, filters.signatureAlgorithm);
    }

    if (filters.keySizes && filters.keySizes.length > 0) {
      const allAlgorithms = filters.keySizes.flatMap((size) => keySizeToAlgorithms(size));
      q = q.whereIn(`${TableName.Certificate}.keyAlgorithm`, allAlgorithms);
    }

    if (filters.caIds) {
      q = q.whereIn(`${TableName.Certificate}.caId`, filters.caIds);
    }

    if (filters.enrollmentTypes && filters.enrollmentTypes.length > 0 && hasProfileJoin) {
      // Mirror the COALESCE expression used in the SELECT: the actual enrollment recorded
      // on the originating certificate_requests row takes precedence over the profile's
      // enrollmentType. Under the application/junction flow every profile defaults to 'api',
      // so filtering on the profile column alone would either match everything (API) or
      // nothing (other methods).
      const placeholders = filters.enrollmentTypes.map(() => "?").join(", ");
      q = q.whereRaw(
        `COALESCE(
          (
            SELECT certificate_requests."enrollmentType"
            FROM certificate_requests
            WHERE certificate_requests."certificateId" = certificates.id
              AND certificate_requests."createdAt" <= ?
            ORDER BY certificate_requests."createdAt" ASC
            LIMIT 1
          ),
          pki_certificate_profiles."enrollmentType",
          CASE
            WHEN certificates."caId" IS NULL AND certificates.source IN ('imported', 'discovered') THEN NULL
            ELSE 'api'
          END
        ) IN (${placeholders})`,
        [getOriginatingRequestLatestCreatedAt(), ...filters.enrollmentTypes]
      );
    }

    if (filters.source) {
      const sources = Array.isArray(filters.source) ? filters.source : [filters.source];
      const includesIssued = sources.includes("issued");
      const otherSources = sources.filter((s) => s !== "issued");

      q = q.andWhere((qb: Knex.QueryBuilder) => {
        if (otherSources.length > 0) {
          void qb.whereIn(`${TableName.Certificate}.source`, otherSources);
        }
        if (includesIssued) {
          void qb.orWhere(`${TableName.Certificate}.source`, "issued").orWhereNull(`${TableName.Certificate}.source`);
        }
      });
    }

    if (filters.notAfterFrom) {
      q = q.andWhere(`${TableName.Certificate}.notAfter`, ">=", filters.notAfterFrom);
    }

    if (filters.notAfterTo) {
      q = q.andWhere(`${TableName.Certificate}.notAfter`, "<=", filters.notAfterTo);
    }

    if (filters.notBeforeFrom) {
      q = q.andWhere(`${TableName.Certificate}.notBefore`, ">=", filters.notBeforeFrom);
    }

    if (filters.notBeforeTo) {
      q = q.andWhere(`${TableName.Certificate}.notBefore`, "<=", filters.notBeforeTo);
    }

    if (filters.applicationId) {
      q = q.andWhere(`${TableName.Certificate}.applicationId`, filters.applicationId);
    }

    if (filters.applicationIds && filters.applicationIds.length > 0) {
      q = q.whereIn(`${TableName.Certificate}.applicationId`, filters.applicationIds);
    }

    return q;
  };

  const countCertificatesInProject = async (
    {
      projectId,
      ...filters
    }: {
      projectId: string;
    } & TInventoryFilterParams,
    permissionFilters?: ProcessedPermissionRules,
    statusAt?: Date
  ) => {
    try {
      interface CountResult {
        count: string;
      }

      let query = db.replicaNode()(TableName.Certificate).where(`${TableName.Certificate}.projectId`, projectId);

      const hasEnrollmentTypeFilter = Boolean(filters.enrollmentTypes);
      if (hasEnrollmentTypeFilter) {
        query = query.leftJoin(
          TableName.PkiCertificateProfile,
          `${TableName.Certificate}.profileId`,
          `${TableName.PkiCertificateProfile}.id`
        );
      }

      query = applyInventoryFilters(query, filters, hasEnrollmentTypeFilter, statusAt) as typeof query;

      if (permissionFilters) {
        query = applyProcessedPermissionRulesToQuery(query, TableName.Certificate, permissionFilters) as typeof query;
      }

      const count = await query.count("*").first();

      return parseInt((count as unknown as CountResult).count || "0", 10);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count all project certificates" });
    }
  };

  const countCertificatesForPkiSubscriber = async (subscriberId: string) => {
    try {
      interface CountResult {
        count: string;
      }

      const query = db
        .replicaNode()(TableName.Certificate)
        .where(`${TableName.Certificate}.pkiSubscriberId`, subscriberId);

      const count = await query.count("*").first();

      return parseInt((count as unknown as CountResult).count || "0", 10);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count all subscriber certificates" });
    }
  };

  const findExpiredSyncedCertificates = async (): Promise<TCertificates[]> => {
    try {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      yesterday.setHours(0, 0, 0, 0);

      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const certs = await db
        .replicaNode()(TableName.Certificate)
        .where("notAfter", ">=", yesterday)
        .where("notAfter", "<", today)
        .whereNotNull("pkiSubscriberId")
        .whereNull("deletedAt");

      return certs;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find expired synced certificates" });
    }
  };

  // Includes deleted certificates. Returns nothing when no identifier is given, never every certificate in the org.
  const findByAnyIdentifierInOrg = async (
    {
      orgId,
      projectId,
      certificateId,
      serialNumbers,
      fingerprintSha1,
      fingerprintSha256
    }: {
      orgId: string;
      projectId?: string;
      certificateId?: string;
      serialNumbers: string[];
      fingerprintSha1?: string;
      fingerprintSha256?: string;
    },
    tx?: Knex
  ): Promise<Pick<TCertificates, "id" | "serialNumber">[]> => {
    if (!certificateId && !serialNumbers.length && !fingerprintSha1 && !fingerprintSha256) return [];

    try {
      const query = (tx || db.replicaNode())(TableName.Certificate)
        .join(TableName.Project, `${TableName.Certificate}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .where((match) => {
          if (certificateId) void match.orWhere(`${TableName.Certificate}.id`, certificateId);
          if (serialNumbers.length) void match.orWhereIn(`${TableName.Certificate}.serialNumber`, serialNumbers);
          if (fingerprintSha1) void match.orWhere(`${TableName.Certificate}.fingerprintSha1`, fingerprintSha1);
          if (fingerprintSha256) void match.orWhere(`${TableName.Certificate}.fingerprintSha256`, fingerprintSha256);
        })
        .select(`${TableName.Certificate}.id`, `${TableName.Certificate}.serialNumber`);

      if (projectId) void query.where(`${TableName.Certificate}.projectId`, projectId);

      return (await query) as Pick<TCertificates, "id" | "serialNumber">[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificates by any identifier in org" });
    }
  };

  // Includes deleted certificates. Matches case-insensitively, served by the `lower("commonName")` index.
  const findByCommonNameInOrg = async (
    { orgId, projectId, commonName, limit }: { orgId: string; projectId?: string; commonName: string; limit: number },
    tx?: Knex
  ): Promise<Pick<TCertificates, "id" | "serialNumber">[]> => {
    try {
      const query = (tx || db.replicaNode())(TableName.Certificate)
        .join(TableName.Project, `${TableName.Certificate}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .whereRaw(`lower("${TableName.Certificate}"."commonName") = ?`, [commonName.toLowerCase()])
        .select(`${TableName.Certificate}.id`, `${TableName.Certificate}.serialNumber`)
        .limit(limit);

      if (projectId) void query.where(`${TableName.Certificate}.projectId`, projectId);

      return (await query) as Pick<TCertificates, "id" | "serialNumber">[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificates by common name in org" });
    }
  };

  const findByThumbprintInOrg = async (
    {
      orgId,
      column,
      fingerprint,
      limit
    }: {
      orgId: string;
      column: "fingerprintSha1" | "fingerprintSha256";
      fingerprint: string;
      limit?: number;
    },
    tx?: Knex
  ): Promise<TCertificates[]> => {
    try {
      const query = (tx || db.replicaNode())(TableName.Certificate)
        .join(TableName.Project, `${TableName.Certificate}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .where(`${TableName.Certificate}.${column}`, fingerprint)
        .orderBy(`${TableName.Certificate}.deletedAt`, "desc", "first")
        .select(selectAllTableCols(TableName.Certificate));

      if (limit) void query.limit(limit);

      return await query;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate by thumbprint in org" });
    }
  };

  const findBySerialNumberInOrg = async (
    { orgId, serialNumber }: { orgId: string; serialNumber?: string },
    tx?: Knex
  ): Promise<TCertificates | undefined> => {
    if (!serialNumber) return undefined;
    try {
      const certificate = await (tx || db.replicaNode())(TableName.Certificate)
        .join(TableName.Project, `${TableName.Certificate}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .where(`${TableName.Certificate}.serialNumber`, serialNumber)
        .orderBy(`${TableName.Certificate}.deletedAt`, "desc", "first")
        .select(selectAllTableCols(TableName.Certificate))
        .first();
      return certificate as TCertificates | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate by serial number in org" });
    }
  };

  const findSameCertificateRecords = async (
    {
      serialNumbers,
      caId,
      fingerprintSha256,
      orgId
    }: { serialNumbers: string[]; caId: string; fingerprintSha256?: string | null; orgId?: string },
    tx?: Knex
  ): Promise<TCertificates[]> => {
    try {
      const records = await (tx || db.replicaNode())(TableName.Certificate)
        .whereIn("serialNumber", serialNumbers)
        .where((sameCertificate) => {
          void sameCertificate.where((onCa) => {
            void onCa.where("caId", caId);
            if (fingerprintSha256) {
              void onCa.where((fingerprint) => {
                void fingerprint.whereNull("fingerprintSha256").orWhere("fingerprintSha256", fingerprintSha256);
              });
            }
          });
          if (fingerprintSha256 && orgId) {
            void sameCertificate.orWhere((withoutCa) => {
              void withoutCa
                .whereNull("caId")
                .where("fingerprintSha256", fingerprintSha256)
                .whereIn("projectId", (projectQuery) => {
                  void projectQuery.select("id").from(TableName.Project).where("orgId", orgId);
                });
            });
          }
        })
        .orderBy("deletedAt", "desc", "first")
        .select(selectAllTableCols(TableName.Certificate));
      return records as TCertificates[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find records of the same certificate" });
    }
  };

  const findActiveCertificatesByIds = async (certificateIds: string[], tx?: Knex): Promise<TCertificates[]> => {
    try {
      if (certificateIds.length === 0) {
        return [];
      }

      const certs = await (tx || db.replicaNode())(TableName.Certificate)
        .whereIn("id", certificateIds)
        .where({ status: CertStatus.ACTIVE })
        .where("notAfter", ">", new Date())
        .whereNull("renewedByCertificateId")
        .whereNull("deletedAt")
        .orderBy("notBefore", "desc")
        .select("*");

      return certs;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find active certificates by IDs" });
    }
  };

  const $applyActiveForSyncEligibility = (query: Knex.QueryBuilder): Knex.QueryBuilder =>
    query
      .where(`${TableName.Certificate}.status`, CertStatus.ACTIVE)
      .where(`${TableName.Certificate}.notAfter`, ">", new Date())
      .whereNull(`${TableName.Certificate}.renewedByCertificateId`)
      .whereNull(`${TableName.Certificate}.deletedAt`);

  const findActiveCertificatesForSync = async (
    filter: TSyncEligibilityFilterParams & { projectId: string },
    options?: { limit?: number; offset?: number },
    permissionFilters?: ProcessedPermissionRules
  ): Promise<(TCertificates & { hasPrivateKey: boolean; canRenewFromCsr: boolean; profileName?: string | null })[]> => {
    try {
      const { projectId, ...inventoryFilters } = filter;

      let query = db
        .replicaNode()(TableName.Certificate)
        .leftJoin(TableName.CertificateSecret, `${TableName.Certificate}.id`, `${TableName.CertificateSecret}.certId`)
        .leftJoin(
          TableName.PkiCertificateProfile,
          `${TableName.Certificate}.profileId`,
          `${TableName.PkiCertificateProfile}.id`
        )
        .select(selectAllTableCols(TableName.Certificate))
        .select(db.ref(`${TableName.CertificateSecret}.certId`).as("privateKeyRef"))
        .select(db.raw(CAN_RENEW_FROM_CSR_SELECT))
        .select(db.ref("slug").withSchema(TableName.PkiCertificateProfile).as("profileName"))
        .andWhere(`${TableName.Certificate}.projectId`, projectId);

      query = $applyActiveForSyncEligibility(query) as typeof query;

      query = applyInventoryFilters(query, inventoryFilters, false) as typeof query;

      if (permissionFilters) {
        query = applyProcessedPermissionRulesToQuery(query, TableName.Certificate, permissionFilters) as typeof query;
      }

      if (options?.offset) {
        query = query.offset(options.offset);
      }

      if (options?.limit) {
        query = query.limit(options.limit);
      }

      query = query.orderBy("createdAt", "desc");

      const certs = await query;
      return certs.map((cert) => ({
        ...cert,
        hasPrivateKey: Boolean(cert.privateKeyRef),
        canRenewFromCsr: Boolean((cert as { canRenewFromCsr?: boolean }).canRenewFromCsr)
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find active certificates for sync" });
    }
  };

  const $buildSyncFilterMatchQuery = (
    filters: TPkiSyncMatchFilters | null | undefined,
    scope: { projectId: string; applicationId: string; certificateId?: string },
    permissionFilters?: ProcessedPermissionRules,
    tx?: Knex
  ) => {
    let query = (tx || db)(TableName.Certificate)
      .leftJoin(
        TableName.PkiCertificateProfile,
        `${TableName.Certificate}.profileId`,
        `${TableName.PkiCertificateProfile}.id`
      )
      .where(`${TableName.Certificate}.projectId`, scope.projectId)
      .andWhere(`${TableName.Certificate}.applicationId`, scope.applicationId);

    query = $applyActiveForSyncEligibility(query) as typeof query;

    if (scope.certificateId) {
      query = query.andWhere(`${TableName.Certificate}.id`, scope.certificateId);
    }

    if (filters?.certificateOrderIds) {
      query = query.whereIn(`${TableName.Certificate}.orderId`, filters.certificateOrderIds);
    }

    if (filters?.profileIds) {
      query = query.whereIn(`${TableName.Certificate}.profileId`, filters.profileIds);
    }

    if (filters?.metadata) {
      query = filters.metadata.length
        ? applyMetadataFilter(query, filters.metadata, "certificateId", TableName.Certificate)
        : query.whereRaw("1 = 0");
    }

    if (permissionFilters) {
      query = applyProcessedPermissionRulesToQuery(query, TableName.Certificate, permissionFilters) as typeof query;
    }

    return query;
  };

  const countCertificatesMatchingSyncFilters = async (
    filters: TPkiSyncMatchFilters | null | undefined,
    scope: { projectId: string; applicationId: string },
    permissionFilters?: ProcessedPermissionRules
  ): Promise<number> => {
    try {
      const result = (await $buildSyncFilterMatchQuery(filters, scope, permissionFilters).count(
        `${TableName.Certificate}.id as count`
      )) as unknown as Array<{ count: string }>;

      return Number(result?.[0]?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count certificates matching sync filters" });
    }
  };

  const findReadableCertificateIds = async (
    certificateIds: string[],
    projectId: string,
    permissionFilters?: ProcessedPermissionRules
  ): Promise<string[]> => {
    try {
      if (certificateIds.length === 0) return [];

      let query = db(TableName.Certificate)
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereIn(`${TableName.Certificate}.id`, certificateIds);

      if (permissionFilters) {
        query = applyProcessedPermissionRulesToQuery(query, TableName.Certificate, permissionFilters) as typeof query;
      }

      const rows = (await query.select(`${TableName.Certificate}.id`)) as { id: string }[];

      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find readable certificates by IDs" });
    }
  };

  const findLatestCertificatesByOrderIds = async (
    orderIds: string[],
    scope: { projectId: string; applicationId: string },
    permissionFilters?: ProcessedPermissionRules
  ): Promise<{ orderId: string; commonName: string; altNames: string | null }[]> => {
    try {
      if (orderIds.length === 0) return [];

      let query = db
        .replicaNode()(TableName.Certificate)
        .where(`${TableName.Certificate}.projectId`, scope.projectId)
        .andWhere(`${TableName.Certificate}.applicationId`, scope.applicationId)
        .whereIn(`${TableName.Certificate}.orderId`, orderIds);

      if (permissionFilters) {
        query = applyProcessedPermissionRulesToQuery(query, TableName.Certificate, permissionFilters) as typeof query;
      }

      const rows = await query
        .distinctOn(`${TableName.Certificate}.orderId`)
        .orderBy(`${TableName.Certificate}.orderId`, "asc")
        .orderByRaw(`"${TableName.Certificate}"."deletedAt" IS NOT NULL`)
        .orderBy([
          { column: `${TableName.Certificate}.notBefore`, order: "desc" },
          { column: `${TableName.Certificate}.createdAt`, order: "desc" }
        ])
        .select(
          `${TableName.Certificate}.orderId`,
          `${TableName.Certificate}.commonName`,
          `${TableName.Certificate}.altNames`
        );

      return rows as { orderId: string; commonName: string; altNames: string | null }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find latest certificates by order IDs" });
    }
  };

  const findCertificatesMatchingSyncFilters = async (
    filters: TPkiSyncMatchFilters | null | undefined,
    scope: { projectId: string; applicationId: string; certificateId?: string },
    options?: { offset?: number; limit?: number; permissionFilters?: ProcessedPermissionRules; tx?: Knex }
  ): Promise<TMatchedSyncCertificate[]> => {
    try {
      let query = $buildSyncFilterMatchQuery(filters, scope, options?.permissionFilters, options?.tx);

      if (options?.offset) {
        query = query.offset(options.offset);
      }

      if (options?.limit) {
        query = query.limit(options.limit);
      }

      return (await query
        .orderBy(`${TableName.Certificate}.commonName`, "asc")
        .select(
          `${TableName.Certificate}.id`,
          `${TableName.Certificate}.commonName`,
          `${TableName.Certificate}.serialNumber`,
          `${TableName.Certificate}.notAfter`,
          `${TableName.Certificate}.orderId`,
          db.ref("slug").withSchema(TableName.PkiCertificateProfile).as("profileName")
        )) as TMatchedSyncCertificate[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificates matching sync filters" });
    }
  };

  const countActiveCertificatesForSync = async (
    filter: TSyncEligibilityFilterParams & { projectId: string },
    permissionFilters?: ProcessedPermissionRules
  ) => {
    try {
      interface CountResult {
        count: string;
      }

      const { projectId, ...inventoryFilters } = filter;

      let query = db.replicaNode()(TableName.Certificate).where(`${TableName.Certificate}.projectId`, projectId);

      query = $applyActiveForSyncEligibility(query) as typeof query;
      query = applyInventoryFilters(query, inventoryFilters, false) as typeof query;

      if (permissionFilters) {
        query = applyProcessedPermissionRulesToQuery(query, TableName.Certificate, permissionFilters) as typeof query;
      }

      const count = await query.count("*").first();

      return parseInt((count as unknown as CountResult).count || "0", 10);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count active certificates for sync" });
    }
  };

  const findCertificatesEligibleForRenewal = async ({
    limit,
    offset
  }: {
    limit: number;
    offset: number;
  }): Promise<
    (TCertificates & { profileName?: string; applicationName?: string | null; hasPrivateKey: boolean })[]
  > => {
    try {
      const now = new Date();
      const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

      const certs = (await db
        .replicaNode()(TableName.Certificate)
        .select(selectAllTableCols(TableName.Certificate))
        .select(db.ref("slug").withSchema(TableName.PkiCertificateProfile).as("profileName"))
        .select(db.ref("name").withSchema(TableName.PkiApplication).as("applicationName"))
        .select(db.ref("certId").withSchema(TableName.CertificateSecret).as("privateKeyRef"))
        .leftJoin(
          TableName.PkiCertificateProfile,
          `${TableName.Certificate}.profileId`,
          `${TableName.PkiCertificateProfile}.id`
        )
        .leftJoin(TableName.PkiApplication, `${TableName.Certificate}.applicationId`, `${TableName.PkiApplication}.id`)
        .leftJoin(TableName.CertificateSecret, `${TableName.Certificate}.id`, `${TableName.CertificateSecret}.certId`)
        .where((qb) => {
          void qb.whereNotNull(`${TableName.CertificateSecret}.certId`).orWhereRaw(CAN_RENEW_FROM_CSR_CONDITION);
        })
        .where(`${TableName.Certificate}.status`, CertStatus.ACTIVE)
        .whereNull(`${TableName.Certificate}.renewedByCertificateId`)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .whereNull(`${TableName.Certificate}.renewalError`)
        .whereNull(`${TableName.Certificate}.revokedAt`)
        .whereNotNull(`${TableName.Certificate}.profileId`)
        .whereNotExists((qb) => {
          void qb
            .select(db.raw("1"))
            .from(TableName.ApprovalRequests)
            .where((heldQb) => {
              void heldQb
                .where((importedOrDiscoveredQb) => {
                  void importedOrDiscoveredQb
                    .whereNotNull(`${TableName.Certificate}.source`)
                    .whereNot(`${TableName.Certificate}.source`, CertificateSource.Issued);
                })
                .orWhereRaw(
                  `"${TableName.ApprovalRequests}"."requestData"->'requestData'->'renewal'->>'raisedByAutoRenewal' = 'true'`
                )
                // Requests raised before the flag existed with no requester: usually the daily job, though a manual
                // renewal whose requester was deleted looks the same. Skipping only waits for it to be decided.
                .orWhere((legacyAutoRenewalQb) => {
                  void legacyAutoRenewalQb
                    .whereRaw(
                      `"${TableName.ApprovalRequests}"."requestData"->'requestData'->'renewal'->'raisedByAutoRenewal' IS NULL`
                    )
                    .whereNull(`${TableName.ApprovalRequests}.requesterId`)
                    .whereNull(`${TableName.ApprovalRequests}.machineIdentityId`);
                })
                .orWhereExists((alwaysHeldQb) => {
                  void alwaysHeldQb
                    .select(db.raw("1"))
                    .from(TableName.ApprovalPolicies)
                    .whereRaw(`"${TableName.ApprovalPolicies}"."id" = "${TableName.ApprovalRequests}"."policyId"`)
                    .whereRaw(`"${TableName.ApprovalPolicies}"."constraints"->'constraints'->>'operation' = ?`, [
                      CertRequestPolicyOperation.Renewal
                    ]);
                });
            })
            .where(`${TableName.ApprovalRequests}.type`, ApprovalPolicyType.CertRequest)
            .where(`${TableName.ApprovalRequests}.status`, ApprovalRequestStatus.Pending)
            // An hourly job marks expired requests, so until then one past its expiry still reads as pending.
            .where((unexpiredQb) => {
              void unexpiredQb
                .whereNull(`${TableName.ApprovalRequests}.expiresAt`)
                .orWhere(`${TableName.ApprovalRequests}.expiresAt`, ">", now);
            })
            .whereRaw(`"${TableName.ApprovalRequests}"."projectId" = "${TableName.Certificate}"."projectId"`)
            .whereRaw(`${PENDING_RENEWAL_CERTIFICATE_ID} = "${TableName.Certificate}"."id"::text`);
        })
        .whereNotNull(`${TableName.Certificate}.notAfter`)
        .where(`${TableName.Certificate}.notAfter`, ">", now)
        .whereNotNull(`${TableName.Certificate}.renewBeforeDays`)
        .where(`${TableName.Certificate}.renewBeforeDays`, ">", 0)
        .whereRaw(
          `"${TableName.Certificate}"."notAfter" - INTERVAL '1 day' * "${TableName.Certificate}"."renewBeforeDays" <= ?`,
          [endOfDay]
        )
        .limit(limit)
        .offset(offset)
        .orderBy(`${TableName.Certificate}.notAfter`, "asc")) as (TCertificates & {
        profileName?: string;
        applicationName?: string | null;
        privateKeyRef: string | null;
      })[];

      return certs.map(({ privateKeyRef, ...cert }) => ({ ...cert, hasPrivateKey: privateKeyRef !== null }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificates eligible for renewal" });
    }
  };

  const $renewalsAwaitingApproval = (
    { certificateId, projectId }: { certificateId: string; projectId: string },
    tx?: Knex
  ) =>
    (tx || db)(TableName.ApprovalRequests)
      .where({ projectId, type: ApprovalPolicyType.CertRequest, status: ApprovalRequestStatus.Pending })
      .where((unexpiredQb) => {
        void unexpiredQb.whereNull("expiresAt").orWhere("expiresAt", ">", new Date());
      })
      .where((renewalQb) => {
        void renewalQb
          .whereRaw(`${PENDING_RENEWAL_CERTIFICATE_ID} = ?`, [certificateId])
          .orWhereRaw(`${PENDING_RE_ENROLLMENT_CERTIFICATE_ID} = ?`, [certificateId]);
      });

  const hasRenewalAwaitingApproval = async (certificate: { certificateId: string; projectId: string }, tx?: Knex) => {
    try {
      const row = await $renewalsAwaitingApproval(certificate, tx).first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check renewal awaiting approval" });
    }
  };

  // One renewal of a certificate waits at a time, but requests raised before that rule can still be pending together.
  const findCertificateRequestIdsOfRenewalsAwaitingApproval = async (
    certificate: { certificateId: string; projectId: string },
    tx?: Knex
  ) => {
    try {
      const rows = await $renewalsAwaitingApproval(certificate, tx)
        .orderBy("createdAt", "desc")
        .limit(10)
        .select<{ certificateRequestId: string | null }[]>(
          db.raw(`"requestData"->'requestData'->>'certificateRequestId' as "certificateRequestId"`)
        );
      return rows.flatMap((row) => (row.certificateRequestId ? [row.certificateRequestId] : []));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find renewals awaiting approval" });
    }
  };

  const $findPendingCertificateActionRequest = async (
    type: TCertificateActionPolicyType,
    { certificateId, projectId }: { certificateId: string; projectId: string },
    tx?: Knex
  ) => {
    try {
      const row = await (tx || db)(TableName.ApprovalRequests)
        .where({ projectId, type, status: ApprovalRequestStatus.Pending })
        .whereRaw(`"${TableName.ApprovalRequests}"."requestData"->'requestData'->>'certificateId' = ?`, [certificateId])
        .first("id", "expiresAt");
      return row as { id: string; expiresAt: Date | null } | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: `Find pending ${type} approval request` });
    }
  };

  const findPendingRevocationApprovalRequest = (filter: { certificateId: string; projectId: string }, tx?: Knex) =>
    $findPendingCertificateActionRequest(ApprovalPolicyType.CertRevocation, filter, tx);

  const findPendingDeletionApprovalRequest = (filter: { certificateId: string; projectId: string }, tx?: Knex) =>
    $findPendingCertificateActionRequest(ApprovalPolicyType.CertDeletion, filter, tx);

  const getOriginatingRequestByCertId = async (certId: string, tx?: Knex): Promise<TOriginatingCertificateRequest> => {
    try {
      // Primary, not replica: eligibility checks must not miss a recently-issued request row.
      const row = (await originatingCertificateRequestQuery(tx || db, certId)
        .select(
          `${TableName.CertificateRequests}.enrollmentType`,
          `${TableName.CertificateRequests}.csr`,
          `${TableName.CertificateRequests}.commonName`,
          `${TableName.CertificateRequests}.organization`,
          `${TableName.CertificateRequests}.organizationalUnit`,
          `${TableName.CertificateRequests}.country`,
          `${TableName.CertificateRequests}.state`,
          `${TableName.CertificateRequests}.locality`,
          `${TableName.CertificateRequests}.domainComponents`,
          `${TableName.CertificateRequests}.altNames`,
          `${TableName.CertificateRequests}.keyUsages`,
          `${TableName.CertificateRequests}.extendedKeyUsages`,
          `${TableName.CertificateRequests}.customExtensions`,
          `${TableName.CertificateRequests}.keyAlgorithm`,
          `${TableName.CertificateRequests}.signatureAlgorithm`
        )
        .first()) as Partial<TOriginatingCertificateRequest> | undefined;

      return {
        exists: Boolean(row),
        enrollmentType: row?.enrollmentType ?? null,
        csr: row?.csr ?? null,
        commonName: row?.commonName ?? null,
        organization: row?.organization ?? null,
        organizationalUnit: row?.organizationalUnit ?? null,
        country: row?.country ?? null,
        state: row?.state ?? null,
        locality: row?.locality ?? null,
        domainComponents: row?.domainComponents ?? null,
        altNames: row?.altNames ?? null,
        keyUsages: row?.keyUsages ?? null,
        extendedKeyUsages: row?.extendedKeyUsages ?? null,
        customExtensions: row?.customExtensions ?? null,
        keyAlgorithm: row?.keyAlgorithm ?? null,
        signatureAlgorithm: row?.signatureAlgorithm ?? null
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Get originating request by cert id" });
    }
  };

  const canRenewFromCsr = async (certId: string, tx?: Knex): Promise<boolean> => {
    try {
      // Primary, not replica: the auto-renewal toggle must see a CSR stored moments ago.
      const row = (await (tx || db)(TableName.Certificate)
        .where(`${TableName.Certificate}.id`, certId)
        .select(db.raw(CAN_RENEW_FROM_CSR_SELECT))
        .first()) as { canRenewFromCsr?: boolean } | undefined;
      return Boolean(row?.canRenewFromCsr);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check whether a certificate can renew from a CSR" });
    }
  };

  const getRequestEnrollmentTypeByCertId = async (certId: string, tx?: Knex): Promise<string | null> =>
    (await getOriginatingRequestByCertId(certId, tx)).enrollmentType;

  type TCertificateWithInventoryFields = TCertificates & {
    hasPrivateKey: boolean;
    canRenewFromCsr: boolean;
    isRenewedByClient: boolean;
    caName?: string | null;
    profileName?: string | null;
    enrollmentType?: string | null;
    applicationName?: string | null;
  };

  const findWithPrivateKeyInfo = async (
    filter: Partial<Omit<TCertificates, "status" | "keyAlgorithm" | "source"> & TInventoryFilterParams>,
    options?: {
      offset?: number;
      limit?: number;
      sort?: [string, "asc" | "desc"][];
      sortByCurrentStatus?: boolean;
      statusAt?: Date;
    },
    permissionFilters?: ProcessedPermissionRules
  ): Promise<TCertificateWithInventoryFields[]> => {
    try {
      const statusAt = options?.statusAt ?? new Date();
      let query = db
        .replicaNode()(TableName.Certificate)
        .leftJoin(TableName.CertificateSecret, `${TableName.Certificate}.id`, `${TableName.CertificateSecret}.certId`)
        .leftJoin(
          TableName.CertificateAuthority,
          `${TableName.Certificate}.caId`,
          `${TableName.CertificateAuthority}.id`
        )
        .leftJoin(
          TableName.PkiCertificateProfile,
          `${TableName.Certificate}.profileId`,
          `${TableName.PkiCertificateProfile}.id`
        )
        .leftJoin(TableName.PkiApplication, `${TableName.Certificate}.applicationId`, `${TableName.PkiApplication}.id`)
        .joinRaw(ORIGINATING_REQUEST_LATERAL_JOIN, [getOriginatingRequestLatestCreatedAt()])
        .select(selectAllTableCols(TableName.Certificate))
        .select(db.ref(`${TableName.CertificateSecret}.certId`).as("privateKeyRef"))
        .select(db.ref("name").withSchema(TableName.CertificateAuthority).as("caName"))
        .select(db.ref("slug").withSchema(TableName.PkiCertificateProfile).as("profileName"))
        .select(INVENTORY_RENEWAL_SELECTS.map((select) => db.raw(select)))
        .select(db.ref("name").withSchema(TableName.PkiApplication).as("applicationName"));

      const {
        friendlyName,
        commonName,
        search,
        excludeFriendlyNameFromSearch,
        status,
        includeDeleted,
        profileIds,
        fromDate,
        toDate,
        metadataFilter,
        extendedKeyUsage,
        keyAlgorithm,
        excludeKeyAlgorithm,
        signatureAlgorithm,
        keySizes,
        caIds,
        enrollmentTypes,
        source,
        notAfterFrom,
        notAfterTo,
        notBeforeFrom,
        notBeforeTo,
        applicationIds,
        ...regularFilters
      } = filter;

      Object.entries(regularFilters).forEach(([key, value]) => {
        if (value !== undefined && value !== null) {
          query = query.andWhere(`${TableName.Certificate}.${key}`, value);
        }
      });

      query = applyInventoryFilters(
        query,
        {
          friendlyName,
          commonName,
          search,
          excludeFriendlyNameFromSearch,
          status,
          includeDeleted,
          profileIds,
          fromDate,
          toDate,
          metadataFilter,
          extendedKeyUsage,
          keyAlgorithm,
          excludeKeyAlgorithm,
          signatureAlgorithm,
          keySizes,
          caIds,
          enrollmentTypes,
          source,
          notAfterFrom,
          notAfterTo,
          notBeforeFrom,
          notBeforeTo,
          applicationIds
        },
        true,
        statusAt
      ) as typeof query;

      if (permissionFilters) {
        query = applyProcessedPermissionRulesToQuery(query, TableName.Certificate, permissionFilters) as typeof query;
      }

      if (options?.offset) {
        query = query.offset(options.offset);
      }
      if (options?.limit) {
        query = query.limit(options.limit);
      }
      if (options?.sort?.length) {
        options.sort.forEach(([column, direction]) => {
          if (column === "status" && options.sortByCurrentStatus) {
            query = query.orderByRaw(`${CURRENT_STATUS_SQL} ${direction === OrderByDirection.ASC ? "ASC" : "DESC"}`, [
              statusAt
            ]);
            return;
          }
          query = query.orderBy(`${TableName.Certificate}.${column}`, direction);
        });
        // sort columns are not unique, so without a tiebreaker offset paging can repeat or skip rows
        query = query.orderBy(`${TableName.Certificate}.id`, options.sort[options.sort.length - 1][1]);
      }

      const results = await query;
      return results.map((row) => ({
        ...row,
        hasPrivateKey: row.privateKeyRef !== null,
        canRenewFromCsr: Boolean((row as { canRenewFromCsr?: boolean }).canRenewFromCsr),
        isRenewedByClient: Boolean((row as { isRenewedByClient?: boolean }).isRenewedByClient)
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificates with private key info" });
    }
  };

  type TCertificateWithRequestDetails = TCertificates & {
    caName?: string | null;
    profileName?: string | null;
    applicationName?: string | null;
    caType?: "internal" | "external" | null;
    hasPrivateKey: boolean;
    canRenewFromCsr: boolean;
    enrollmentType?: string | null;
    isRenewedByClient: boolean;
  };

  type TCertificateLookupFilter =
    | { id: string; serialNumber?: never; orgId?: never }
    | { id?: never; serialNumber: string; orgId: string };

  const findByIdForUpdate = async (id: string, tx: Knex) => {
    try {
      return await tx(TableName.Certificate).where({ id }).forUpdate().first();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate by id for update" });
    }
  };

  const findLatestRenewalOf = async (anchor: { id: string; orderId: string }, tx?: Knex): Promise<string | null> => {
    try {
      const newer = await (tx || db.replicaNode())(TableName.Certificate)
        .where("orderId", anchor.orderId)
        .whereNot("status", CertStatus.REVOKED)
        .whereNull("deletedAt")
        .where("notAfter", ">", db.raw("NOW()"))
        .whereRaw(`("createdAt", "id") > (SELECT "createdAt", "id" FROM ?? WHERE "id" = ?)`, [
          TableName.Certificate,
          anchor.id
        ])
        .orderBy([
          { column: "createdAt", order: "desc" },
          { column: "id", order: "desc" }
        ])
        .select("id")
        .first();

      return newer?.id ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find latest renewal of certificate" });
    }
  };

  const findOneLiveFirst = async (
    filter: Parameters<typeof certificateOrm.find>[0],
    tx?: Knex
  ): Promise<TCertificates | undefined> => {
    const [certificate] = await certificateOrm.find(filter, { limit: 1, sort: [["deletedAt", "desc", "first"]], tx });
    return certificate;
  };

  const toSerialNumberLockKey = (serialNumber: string) => `certificate-serial:${toMinimalSerialNumber(serialNumber)}`;

  const lockSerialNumber = async (serialNumber: string, tx: Knex) => {
    await tx.raw("SELECT pg_advisory_xact_lock(hashtext(?))", [toSerialNumberLockKey(serialNumber)]);
  };

  const lockSerialNumbers = async (serialNumbers: string[], tx: Knex) => {
    const keys = [...new Set(serialNumbers.map(toSerialNumberLockKey))];
    if (!keys.length) return;
    await tx.raw("SELECT pg_advisory_xact_lock(hashtext(key)) FROM unnest(?::text[]) AS key ORDER BY key", [keys]);
  };

  const findWithFullDetails = async (
    filter: TCertificateLookupFilter,
    tx?: Knex
  ): Promise<TCertificateWithRequestDetails | undefined> => {
    try {
      let query = (tx || db.replicaNode())(TableName.Certificate)
        .leftJoin(
          TableName.CertificateAuthority,
          `${TableName.Certificate}.caId`,
          `${TableName.CertificateAuthority}.id`
        )
        .leftJoin(
          TableName.PkiCertificateProfile,
          `${TableName.Certificate}.profileId`,
          `${TableName.PkiCertificateProfile}.id`
        )
        .leftJoin(
          TableName.InternalCertificateAuthority,
          `${TableName.CertificateAuthority}.id`,
          `${TableName.InternalCertificateAuthority}.caId`
        )
        .leftJoin(TableName.PkiApplication, `${TableName.Certificate}.applicationId`, `${TableName.PkiApplication}.id`)
        .leftJoin(TableName.CertificateSecret, `${TableName.Certificate}.id`, `${TableName.CertificateSecret}.certId`)
        .joinRaw(ORIGINATING_REQUEST_LATERAL_JOIN, [getOriginatingRequestLatestCreatedAt()])
        .select(selectAllTableCols(TableName.Certificate))
        .select(db.ref("name").withSchema(TableName.CertificateAuthority).as("caName"))
        .select(db.ref("slug").withSchema(TableName.PkiCertificateProfile).as("profileName"))
        .select(db.ref("name").withSchema(TableName.PkiApplication).as("applicationName"))
        .select(db.ref("id").withSchema(TableName.InternalCertificateAuthority).as("internalCaId"))
        .select(db.ref("certId").withSchema(TableName.CertificateSecret).as("privateKeyRef"))
        .select(INVENTORY_RENEWAL_SELECTS.map((select) => db.raw(select)));

      if (filter.id) {
        query = query.where(`${TableName.Certificate}.id`, filter.id);
      } else {
        query = query
          .whereIn(`${TableName.Certificate}.projectId`, (projectQuery) => {
            void projectQuery.select("id").from(TableName.Project).where("orgId", filter.orgId);
          })
          .where(`${TableName.Certificate}.serialNumber`, filter.serialNumber)
          .orderBy(`${TableName.Certificate}.deletedAt`, "desc", "first");
      }

      const result = (await query.first()) as
        | (TCertificateWithRequestDetails & { internalCaId?: string | null; privateKeyRef?: string | null })
        | undefined;

      if (!result) {
        return undefined;
      }

      const { internalCaId, privateKeyRef, ...rest } = result;

      let caType: "internal" | "external" | null = null;
      if (result.caId) {
        caType = internalCaId ? "internal" : "external";
      }

      return {
        ...rest,
        caType,
        hasPrivateKey: Boolean(privateKeyRef),
        canRenewFromCsr: Boolean(rest.canRenewFromCsr),
        isRenewedByClient: Boolean(rest.isRenewedByClient)
      } as TCertificateWithRequestDetails;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate with full details" });
    }
  };

  const getDashboardStats = async (projectId: string) => {
    try {
      const now = new Date();
      const thirtyDaysFromNow = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

      interface TotalsRow {
        total: number;
        active: number;
        renewed: number;
        expiringSoon: number;
        expired: number;
        revoked: number;
        expiringSoonNoAutoRenewal: number;
        expiredNotRenewed: number;
      }

      interface LabelCount {
        label: string | null;
        count: string;
      }

      interface LabelCountWithId extends LabelCount {
        id: string | null;
        isSelfSigned: boolean;
      }

      interface BucketCount {
        bucket: string;
        count: string;
      }

      const [totalsRow] = await db
        .replicaNode()(TableName.Certificate)
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .select(
          db.raw("COUNT(*)::int as total"),
          db.raw(
            `COUNT(*) FILTER (WHERE "${TableName.Certificate}"."notAfter" > ? AND "${TableName.Certificate}"."status" != ? AND "${TableName.Certificate}"."renewedByCertificateId" IS NULL)::int as active`,
            [now, CertStatus.REVOKED]
          ),
          db.raw(
            `COUNT(*) FILTER (WHERE "${TableName.Certificate}"."notAfter" > ? AND "${TableName.Certificate}"."status" != ? AND "${TableName.Certificate}"."renewedByCertificateId" IS NOT NULL)::int as renewed`,
            [now, CertStatus.REVOKED]
          ),
          db.raw(
            `COUNT(*) FILTER (WHERE "${TableName.Certificate}"."notAfter" > ? AND "${TableName.Certificate}"."notAfter" <= ? AND "${TableName.Certificate}"."status" != ? AND "${TableName.Certificate}"."renewedByCertificateId" IS NULL)::int as "expiringSoon"`,
            [now, thirtyDaysFromNow, CertStatus.REVOKED]
          ),
          db.raw(
            `COUNT(*) FILTER (WHERE "${TableName.Certificate}"."notAfter" <= ? AND "${TableName.Certificate}"."status" != ?)::int as expired`,
            [now, CertStatus.REVOKED]
          ),
          db.raw(`COUNT(*) FILTER (WHERE "${TableName.Certificate}"."status" = ?)::int as revoked`, [
            CertStatus.REVOKED
          ]),
          db.raw(
            `COUNT(*) FILTER (WHERE "${TableName.Certificate}"."notAfter" > ? AND "${TableName.Certificate}"."notAfter" <= ? AND "${TableName.Certificate}"."status" != ? AND "${TableName.Certificate}"."renewedByCertificateId" IS NULL AND "${TableName.Certificate}"."renewBeforeDays" IS NULL)::int as "expiringSoonNoAutoRenewal"`,
            [now, thirtyDaysFromNow, CertStatus.REVOKED]
          ),
          db.raw(
            `COUNT(*) FILTER (WHERE "${TableName.Certificate}"."notAfter" <= ? AND "${TableName.Certificate}"."status" != ? AND "${TableName.Certificate}"."renewedByCertificateId" IS NULL)::int as "expiredNotRenewed"`,
            [now, CertStatus.REVOKED]
          )
        );

      const totals = totalsRow as unknown as TotalsRow;

      const byAlgorithm = await db
        .replicaNode()(TableName.Certificate)
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .select(`${TableName.Certificate}.keyAlgorithm as label`)
        .count("* as count")
        .groupBy(`${TableName.Certificate}.keyAlgorithm`);

      // Issuance never sets `source`, and only a self-signed profile issues without a CA. The request
      // check covers certificates whose profile was deleted, which nulls `profileId`.
      const isSelfSignedExpr = `(
        certificates."caId" IS NULL
        AND COALESCE(certificates.source, 'issued') = 'issued'
        AND (
          certificates."profileId" IS NOT NULL
          OR EXISTS (SELECT 1 FROM certificate_requests WHERE certificate_requests."certificateId" = certificates.id)
        )
      )`;

      const byCA = await db
        .replicaNode()(TableName.Certificate)
        .leftJoin(
          TableName.CertificateAuthority,
          `${TableName.Certificate}.caId`,
          `${TableName.CertificateAuthority}.id`
        )
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .select(`${TableName.CertificateAuthority}.id as id`)
        .select(`${TableName.CertificateAuthority}.name as label`)
        .select(db.raw(`${isSelfSignedExpr} as "isSelfSigned"`))
        .count("* as count")
        .groupBy(`${TableName.CertificateAuthority}.id`, `${TableName.CertificateAuthority}.name`)
        .groupByRaw(isSelfSignedExpr);

      const byStatus = [
        { label: "Active", count: totals.active },
        { label: "Renewed", count: totals.renewed },
        { label: "Expired", count: totals.expired },
        { label: "Revoked", count: totals.revoked }
      ];

      const byEnrollmentMethod = await db
        .replicaNode()(TableName.Certificate)
        .leftJoin(
          TableName.PkiCertificateProfile,
          `${TableName.Certificate}.profileId`,
          `${TableName.PkiCertificateProfile}.id`
        )
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .select(
          db.raw(
            `COALESCE(
              (
                SELECT certificate_requests."enrollmentType"
                FROM certificate_requests
                WHERE certificate_requests."certificateId" = certificates.id
                ORDER BY certificate_requests."createdAt" ASC
                LIMIT 1
              ),
              pki_certificate_profiles."enrollmentType",
              CASE
                WHEN certificates."caId" IS NULL AND certificates.source IN ('imported', 'discovered') THEN NULL
                ELSE 'api'
              END
            ) as label`
          )
        )
        .count("* as count")
        .groupBy("label");

      const sevenDaysFromNow = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      const sixtyDaysFromNow = new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000);
      const ninetyDaysFromNow = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

      const expirationBuckets = await db
        .replicaNode()(TableName.Certificate)
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .where(`${TableName.Certificate}.status`, "!=", CertStatus.REVOKED)
        .where((qb) => {
          void qb
            .whereNull(`${TableName.Certificate}.renewedByCertificateId`)
            .orWhere(`${TableName.Certificate}.notAfter`, "<=", now);
        })
        .select(
          db.raw(
            `CASE
              WHEN "${TableName.Certificate}"."notAfter" < ? THEN 'expired'
              WHEN "${TableName.Certificate}"."notAfter" <= ? THEN '0-7d'
              WHEN "${TableName.Certificate}"."notAfter" <= ? THEN '8-30d'
              WHEN "${TableName.Certificate}"."notAfter" <= ? THEN '31-60d'
              WHEN "${TableName.Certificate}"."notAfter" <= ? THEN '61-90d'
              ELSE '90d+'
            END as bucket`,
            [now, sevenDaysFromNow, thirtyDaysFromNow, sixtyDaysFromNow, ninetyDaysFromNow]
          )
        )
        .select(db.raw("count(*)::int as count"))
        .groupBy("bucket");

      const validityBuckets = await db
        .replicaNode()(TableName.Certificate)
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .where(`${TableName.Certificate}.status`, "!=", CertStatus.REVOKED)
        .whereNull(`${TableName.Certificate}.renewedByCertificateId`)
        .where(`${TableName.Certificate}.notAfter`, ">", now)
        .whereRaw(`"${TableName.Certificate}"."extendedKeyUsages" @> ARRAY[?]::text[]`, ["serverAuth"])
        .select(
          db.raw(
            `CASE
              WHEN EXTRACT(EPOCH FROM ("${TableName.Certificate}"."notAfter" - "${TableName.Certificate}"."notBefore")) / 86400 <= 47 THEN '<=47d'
              WHEN EXTRACT(EPOCH FROM ("${TableName.Certificate}"."notAfter" - "${TableName.Certificate}"."notBefore")) / 86400 <= 99 THEN '48-99d'
              WHEN EXTRACT(EPOCH FROM ("${TableName.Certificate}"."notAfter" - "${TableName.Certificate}"."notBefore")) / 86400 <= 199 THEN '100-199d'
              ELSE '>=200d'
            END as bucket`
          )
        )
        .select(db.raw("count(*)::int as count"))
        .groupBy("bucket");

      return {
        totals: {
          total: totals.total,
          active: totals.active,
          renewed: totals.renewed,
          expiringSoon: totals.expiringSoon,
          expired: totals.expired,
          revoked: totals.revoked
        },
        expiringSoonNoAutoRenewal: totals.expiringSoonNoAutoRenewal,
        expiredNotRenewed: totals.expiredNotRenewed,
        distributions: {
          byEnrollmentMethod: (byEnrollmentMethod as unknown as LabelCount[]).map((r) => ({
            label: r.label || "Other",
            count: Number(r.count)
          })),
          byAlgorithm: (byAlgorithm as unknown as LabelCount[]).map((r) => ({
            label: r.label || "Unknown",
            count: Number(r.count)
          })),
          byCA: (byCA as unknown as LabelCountWithId[]).map((r) => {
            let label = r.isSelfSigned ? "Self-signed" : "External";
            if (r.id) label = r.label || "Unknown";
            return { id: r.id ?? undefined, label, count: Number(r.count) };
          }),
          byStatus
        },
        expirationBuckets: (expirationBuckets as unknown as BucketCount[]).map((r) => ({
          bucket: r.bucket,
          count: Number(r.count)
        })),
        validityBuckets: (validityBuckets as unknown as BucketCount[]).map((r) => ({
          bucket: r.bucket,
          count: Number(r.count)
        }))
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Get dashboard stats" });
    }
  };

  const getActivityTrend = async (projectId: string, daysBack: number) => {
    try {
      const window = getActivityPeriodWindow(daysBack);
      const { startDate, endDate } = window;

      const issued = await db
        .replicaNode()(TableName.Certificate)
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .where(`${TableName.Certificate}.notBefore`, ">=", startDate)
        .where(`${TableName.Certificate}.notBefore`, "<=", endDate)
        .select(selectActivityPeriod(db, window, TableName.Certificate, "notBefore"))
        .select(db.raw("count(*)::int as count"))
        .groupBy("period")
        .orderBy("period");

      const expired = await db
        .replicaNode()(TableName.Certificate)
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .where(`${TableName.Certificate}.notAfter`, ">=", startDate)
        .where(`${TableName.Certificate}.notAfter`, "<=", endDate)
        .where(`${TableName.Certificate}.status`, "!=", CertStatus.REVOKED)
        .select(selectActivityPeriod(db, window, TableName.Certificate, "notAfter"))
        .select(db.raw("count(*)::int as count"))
        .groupBy("period")
        .orderBy("period");

      const revoked = await db
        .replicaNode()(TableName.Certificate)
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .where(`${TableName.Certificate}.status`, CertStatus.REVOKED)
        .where(`${TableName.Certificate}.revokedAt`, ">=", startDate)
        .where(`${TableName.Certificate}.revokedAt`, "<=", endDate)
        .select(selectActivityPeriod(db, window, TableName.Certificate, "revokedAt"))
        .select(db.raw("count(*)::int as count"))
        .groupBy("period")
        .orderBy("period");

      const renewed = await db
        .replicaNode()(TableName.Certificate)
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .whereNotNull(`${TableName.Certificate}.renewedFromCertificateId`)
        .where(`${TableName.Certificate}.notBefore`, ">=", startDate)
        .where(`${TableName.Certificate}.notBefore`, "<=", endDate)
        .select(selectActivityPeriod(db, window, TableName.Certificate, "notBefore"))
        .select(db.raw("count(*)::int as count"))
        .groupBy("period")
        .orderBy("period");

      type PeriodCount = { period: string; count: string };
      const toCountMap = (rows: unknown) => new Map((rows as PeriodCount[]).map((r) => [r.period, Number(r.count)]));

      const issuedMap = toCountMap(issued);
      const expiredMap = toCountMap(expired);
      const revokedMap = toCountMap(revoked);
      const renewedMap = toCountMap(renewed);

      const periods = fillActivityPeriods(window, (period) => ({
        issued: issuedMap.get(period) ?? 0,
        expired: expiredMap.get(period) ?? 0,
        revoked: revokedMap.get(period) ?? 0,
        renewed: renewedMap.get(period) ?? 0
      }));

      return { periods };
    } catch (error) {
      throw new DatabaseError({ error, name: "Get activity trend" });
    }
  };

  const getPqcTrend = async (projectId: string, daysBack: number) => {
    try {
      const window = getActivityPeriodWindow(daysBack);

      const rows = await db
        .replicaNode()(TableName.Certificate)
        .where(`${TableName.Certificate}.projectId`, projectId)
        .whereNull(`${TableName.Certificate}.deletedAt`)
        .where(`${TableName.Certificate}.notBefore`, ">=", window.startDate)
        .where(`${TableName.Certificate}.notBefore`, "<=", window.endDate)
        .select(selectActivityPeriod(db, window, TableName.Certificate, "notBefore"))
        .select(
          db.raw(
            `CASE WHEN "${TableName.Certificate}"."keyAlgorithm" IN (${PQC_KEY_ALGORITHMS.map(() => "?").join(",")}) THEN 'pqc' ELSE 'nonPqc' END as bucket`,
            [...PQC_KEY_ALGORITHMS]
          )
        )
        .select(db.raw("count(*)::int as count"))
        .groupBy("period", "bucket")
        .orderBy("period");

      interface PeriodBucketCount {
        period: string;
        bucket: "pqc" | "nonPqc";
        count: string;
      }
      const typed = rows as unknown as PeriodBucketCount[];
      const pqcMap = new Map<string, number>();
      const nonPqcMap = new Map<string, number>();
      typed.forEach((r) => {
        if (r.bucket === "pqc") pqcMap.set(r.period, Number(r.count));
        else nonPqcMap.set(r.period, Number(r.count));
      });

      const periods = fillActivityPeriods(window, (period) => ({
        pqc: pqcMap.get(period) ?? 0,
        nonPqc: nonPqcMap.get(period) ?? 0
      }));

      return { periods };
    } catch (error) {
      throw new DatabaseError({ error, name: "Get PQC trend" });
    }
  };

  const findByIdForShare = async (id: string, tx: Knex): Promise<TCertificates | undefined> => {
    try {
      return (await tx(TableName.Certificate).where({ id }).forShare().first()) as TCertificates | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate by id for share" });
    }
  };

  const $countLiveCertificates = async (scope: (query: Knex.QueryBuilder) => Knex.QueryBuilder, tx?: Knex) => {
    const [result] = (await scope((tx || db)(TableName.Certificate))
      .where({ status: CertStatus.ACTIVE })
      .whereNull("deletedAt")
      .whereNull("revokedAt")
      .whereNull("renewedByCertificateId")
      .where("notAfter", ">", db.fn.now())
      .count("id as count")) as unknown as [{ count: string }];
    return Number(result.count);
  };

  const countByApplication = (projectId: string, applicationId: string, tx?: Knex) =>
    $countLiveCertificates((query) => query.where({ projectId, applicationId }), tx);

  const countByProfileWithoutApplication = (projectId: string, profileId: string, tx?: Knex) =>
    $countLiveCertificates((query) => query.where({ projectId, profileId }).whereNull("applicationId"), tx);

  const primaryNode = () => db.primaryNode();

  return {
    primaryNode,
    countByApplication,
    countByProfileWithoutApplication,
    ...certificateOrm,
    findOneLiveFirst,
    lockSerialNumber,
    lockSerialNumbers,
    findByIdForUpdate,
    findByIdForShare,
    create,
    countCertificatesInProject,
    countActiveCertificatesForSync,
    countCertificatesForPkiSubscriber,
    findLatestActiveCertForSubscriber,
    findAllActiveCertsForSubscriber,
    findActiveDigiCertCertsByOrderIds,
    findActiveDigiCertCertsByCaId,
    findScepCertsByValidationConnectionsAndSerials,
    findExpiredSyncedCertificates,
    findByAnyIdentifierInOrg,
    findByCommonNameInOrg,
    findByThumbprintInOrg,
    findBySerialNumberInOrg,
    findSameCertificateRecords,
    findActiveCertificatesByIds,
    findActiveCertificatesForSync,
    findCertificatesMatchingSyncFilters,
    countCertificatesMatchingSyncFilters,
    findReadableCertificateIds,
    findLatestCertificatesByOrderIds,
    findCertificatesEligibleForRenewal,
    hasRenewalAwaitingApproval,
    findCertificateRequestIdsOfRenewalsAwaitingApproval,
    findPendingRevocationApprovalRequest,
    findPendingDeletionApprovalRequest,
    getRequestEnrollmentTypeByCertId,
    getOriginatingRequestByCertId,
    canRenewFromCsr,
    findWithPrivateKeyInfo,
    findWithFullDetails,
    findLatestRenewalOf,
    getDashboardStats,
    getActivityTrend,
    getPqcTrend
  };
};
