import type { TPkcs12Entry } from "@app/helpers/pkcs12";
import { ActorType } from "@app/hooks/api/auditLogs/enums";
import { CaType } from "@app/hooks/api/ca/enums";

import {
  CertExtendedKeyUsage,
  CertificateChangeVia,
  CertificateIssuerKind,
  CertificateRenewalKeySource,
  CertificateRequestStatus,
  CertKeyUsage,
  CertSource,
  CertStatus
} from "./enums";

export type TCertificateSubject = {
  commonName?: string;
  organization?: string;
  organizationalUnit?: string;
  country?: string;
  state?: string;
  locality?: string;
  domainComponents?: string[];
};

export type TCertificateFingerprints = {
  sha256: string;
  sha1?: string;
};

export type TCertificateSource = CertSource | null;

export type TCertificateCustomExtension = {
  oid: string;
  critical: boolean;
  value: string;
  displayValue?: string;
  issuerAdded?: boolean;
};

export type TCertificate = {
  customExtensions?: TCertificateCustomExtension[] | null;
  id: string;
  caId: string;
  certificateTemplateId?: string;
  profileId?: string;
  status: CertStatus;
  friendlyName: string;
  commonName: string;
  subjectAltNames: string;
  altNames?: string;
  serialNumber: string;
  orderId?: string;
  notBefore: string;
  notAfter: string;
  keyUsages: CertKeyUsage[];
  extendedKeyUsages: CertExtendedKeyUsage[];
  renewBeforeDays?: number;
  renewedBy?: string;
  renewedFromCertificateId?: string;
  renewedByCertificateId?: string;
  renewalError?: string;
  hasPrivateKey?: boolean;
  canRenewFromCsr?: boolean;
  keyAlgorithm?: string | null;
  signatureAlgorithm?: string | null;
  subject?: TCertificateSubject;
  fingerprints?: TCertificateFingerprints;
  basicConstraints?: {
    isCA: boolean;
    pathLength?: number;
  };
  caName?: string | null;
  profileName?: string | null;
  enrollmentType?: string | null;
  isRenewedByClient?: boolean;
  caType?: CertificateIssuerKind | null;
  externalMetadata?: TCertificateExternalMetadata | null;
  applicationId?: string | null;
  applicationName?: string | null;
  source?: TCertificateSource;
  discoveryMetadata?: {
    issuerCommonName?: string;
    issuerOrganization?: string;
    [key: string]: unknown;
  } | null;
  metadata?: Array<{ key: string; value: string }>;
  deletedAt?: string | null;
  deletedByActorType?: ActorType | null;
  deletedByActorId?: string | null;
  deletedByActorName?: string | null;
  deletedVia?: CertificateChangeVia | null;
  revokedAt?: string | null;
  revocationReason?: number | null;
  revokedByActorType?: ActorType | null;
  revokedByActorId?: string | null;
  revokedByActorName?: string | null;
  revokedVia?: CertificateChangeVia | null;
  renewedAt?: string | null;
  renewedByActorType?: ActorType | null;
  renewedByActorId?: string | null;
  renewedByActorName?: string | null;
  renewedVia?: CertificateChangeVia | null;
};

export type TCertificateByIdResponse = {
  certificate: TCertificate;
};

export type TDeleteCertDTO = {
  id: string;
};

export enum CertificateDeletionStatus {
  PendingApproval = "pending_approval"
}

export type TDeleteCertResponse =
  | {
      status?: never;
      certificate: TCertificate;
    }
  | {
      message: string;
      status: CertificateDeletionStatus.PendingApproval;
      serialNumber: string;
      approvalRequestId: string;
    };

export type TRevokeCertDTO = {
  id: string;
  revocationReason: string;
};

export enum CertificateRevocationStatus {
  Revoked = "revoked",
  PendingApproval = "pending_approval"
}

export type TRevokeCertResponse =
  | {
      message: string;
      status: CertificateRevocationStatus.Revoked;
      serialNumber: string;
      revokedAt: string;
      crlWarning?: string;
    }
  | {
      message: string;
      status: CertificateRevocationStatus.PendingApproval;
      serialNumber: string;
      approvalRequestId: string;
    };

export type TImportPkcs12EntriesDTO = {
  entries: TPkcs12Entry[];
  applicationId?: string;
  profileIdByFingerprint?: Record<string, string>;
  externalMetadataByFingerprint?: Record<string, TCertificateExternalMetadata>;
};

export type TImportPkcs12EntriesResult = {
  entry: TPkcs12Entry;
  error?: string;
};

export type TCertificateExternalMetadata =
  | { type: CaType.DIGICERT; orderId: number; certificateId?: number }
  | { type: CaType.GODADDY; certificateId: string }
  | { type: CaType.ZEROSSL; certificateId: string; validityDays: 90 | 200 }
  | { type: CaType.AWS_ACM_PUBLIC_CA; arn: string; region: string; validationMethod: string }
  | { type: CaType.GCP_CAS; certificateName: string };

export type TImportCertificateDTO = {
  certificatePem: string;
  privateKeyPem?: string;
  chainPem?: string;
  csr?: string;

  pkiCollectionId?: string;
  friendlyName?: string;
  applicationId?: string;
  profileId?: string;
  externalMetadata?: TCertificateExternalMetadata;
};

export type TImportCertificateResponse = {
  certificateId: string;
  certificate: string;
  certificateChain?: string;
  privateKey?: string;
  serialNumber: string;
};

export type TRenewCertificateAttributes = {
  commonName?: string | null;
  organization?: string | null;
  organizationalUnit?: string | null;
  country?: string | null;
  state?: string | null;
  locality?: string | null;
  domainComponents?: string[] | null;
  keyUsages?: string[];
  extendedKeyUsages?: string[];
  altNames?: Array<{
    type: string;
    value: string;
  }>;
  signatureAlgorithm?: string;
  keyAlgorithm?: string;
  ttl?: string;
  basicConstraints?: {
    isCA: boolean;
    pathLength?: number;
  };
  customExtensions?: Array<{
    oid: string;
    value?: string;
    critical?: boolean;
  }>;
};

export type TRenewCertificateDTO = {
  certificateId: string;
  renewalKeySource?: CertificateRenewalKeySource;
  csr?: string;
  attributes?: TRenewCertificateAttributes;
  externalConfiguration?: {
    reissue?: boolean;
  };
};

export type TRenewCertificateResponse = {
  status: CertificateRequestStatus;
  certificate: string;
  issuingCaCertificate: string;
  certificateChain: string;
  privateKey?: string;
  serialNumber: string;
  certificateId: string;
  projectId: string;
  certificateRequestId?: string;
};

export type TUpdateRenewalConfigDTO = {
  certificateId: string;
  renewBeforeDays?: number;
  enableAutoRenewal?: boolean;
};

export type TDownloadPkcs12DTO = {
  certificateId: string;
  password: string;
  alias: string;
};

export type TUnifiedCertificateIssuanceDTO = {
  profileId: string;
  applicationId?: string;
  csr?: string;
  attributes?: {
    commonName?: string | null;
    organization?: string | null;
    organizationalUnit?: string | null;
    country?: string | null;
    state?: string | null;
    locality?: string | null;
    domainComponents?: string[];
    keyUsages?: string[];
    extendedKeyUsages?: string[];
    altNames?: Array<{
      type: string;
      value: string;
    }>;
    signatureAlgorithm?: string;
    keyAlgorithm?: string;
    subjectAlternativeNames?: Array<{
      type: string;
      value: string;
    }>;
    ttl?: string;
    notBefore?: string;
    notAfter?: string;
  };
  removeRootsFromChain?: boolean;
  metadata?: Array<{ key: string; value: string }>;
};

export type TUnifiedCertificateResponse = {
  certificate: {
    certificate: string;
    issuingCaCertificate: string;
    certificateChain: string;
    privateKey?: string;
    serialNumber: string;
    certificateId: string;
  };
  certificateRequestId: string;
};

export type TCertificateRequestResponse = {
  certificateRequestId: string;
  status: "pending_approval" | "pending" | "issued" | "failed" | "rejected";
  projectId: string;
};

export type TUnifiedCertificateIssuanceResponse =
  | TUnifiedCertificateResponse
  | TCertificateRequestResponse;

export type TCertificateRequestDetails = {
  status: "pending" | "issued" | "failed" | "pending_approval" | "rejected";
  certificate: string | null;
  certificateId: string | null;
  privateKey: string | null;
  serialNumber: string | null;
  errorMessage: string | null;
  pendingMessage: string | null;
  commonName: string | null;
  organization: string | null;
  organizationalUnit: string | null;
  country: string | null;
  state: string | null;
  locality: string | null;
  domainComponents: string[] | null;
  basicConstraints: {
    isCA: boolean;
    pathLength?: number;
  } | null;
  customExtensions?: TCertificateCustomExtension[] | null;
  createdAt: string;
  updatedAt: string;
  metadata?: Array<{ key: string; value: string }>;
};

export type TUpdateCertificateDTO = {
  certificateId: string;
  metadata: Array<{ key: string; value: string }>;
};

export type TCertificateRequestListItem = {
  id: string;
  status: "pending_approval" | "pending" | "pending_validation" | "issued" | "failed" | "rejected";
  commonName: string | null;
  altNames: string | null;
  profileId: string | null;
  profileName: string | null;
  caId: string | null;
  certificateId: string | null;
  approvalRequestId: string | null;
  errorMessage: string | null;
  pendingMessage: string | null;
  createdAt: string;
  updatedAt: string;
  certificate: {
    id: string;
    serialNumber: string;
    status: string;
  } | null;
};

export type TCancelCertificateRequestResponse = {
  status: "pending_approval" | "pending" | "pending_validation" | "issued" | "failed" | "rejected";
  cancelled: boolean;
  errorMessage: string | null;
};

export type TListCertificateRequestsResponse = {
  certificateRequests: TCertificateRequestListItem[];
  totalCount: number;
};

export type TListCertificateRequestsParams = {
  offset?: number;
  limit?: number;
  search?: string;
  status?: "pending" | "issued" | "failed";
  fromDate?: Date;
  toDate?: Date;
  profileIds?: string[];
  applicationId?: string;
  sortBy?: string;
  sortOrder?: "asc" | "desc";
  metadataFilter?: Array<{ key: string; value?: string }>;
};

export type TDashboardDistribution = {
  id?: string;
  label: string;
  count: number;
};

export type TExpirationBucket = {
  bucket: string;
  count: number;
};

export type TDashboardStats = {
  totals: {
    total: number;
    active: number;
    renewed: number;
    expiringSoon: number;
    expired: number;
    revoked: number;
  };
  expiringSoonNoAutoRenewal: number;
  expiredNotRenewed: number;
  distributions: {
    byEnrollmentMethod: TDashboardDistribution[];
    byAlgorithm: TDashboardDistribution[];
    byCA: TDashboardDistribution[];
    byStatus: TDashboardDistribution[];
  };
  expirationBuckets: TExpirationBucket[];
  validityBuckets?: TExpirationBucket[];
};

export type TActivityTrendPoint = {
  period: string;
  issued: number;
  expired: number;
  revoked: number;
  renewed: number;
};

export type TActivityTrendResponse = {
  periods: TActivityTrendPoint[];
};

export type TPqcTrendPoint = {
  period: string;
  pqc: number;
  nonPqc: number;
};

export type TPqcTrendResponse = {
  periods: TPqcTrendPoint[];
};

export type TTriggerCertificateRequestValidationResponse = {
  status: CertificateRequestStatus;
  orderStatus?: string;
};

export type TIssuerModifiedField = {
  field: string;
  requested: string;
  issued: string;
};

export type TCertificateRenewalPreview = {
  hasOriginatingRequest: boolean;
  hasOriginatingCsr: boolean;
  request: {
    commonName?: string;
    organization?: string;
    organizationalUnit?: string;
    country?: string;
    state?: string;
    locality?: string;
    domainComponents?: string[];
    altNames: { type: string; value: string }[];
    keyUsages: string[];
    extendedKeyUsages: string[];
    keyAlgorithm?: string;
    signatureAlgorithm?: string;
    customExtensions: { oid: string; value?: string; critical?: boolean }[];
  };
  issuerModifiedFields: TIssuerModifiedField[];
};
