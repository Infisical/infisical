import { Knex } from "knex";
import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { AuditLogInfo } from "@app/ee/services/audit-log/audit-log-types";
import { TActorInput } from "@app/lib/types";

import {
  CertExtendedKeyUsageType,
  certificateAttributesSchema,
  CertificateIssuanceOperation,
  CertificateRequestStatus,
  CertKeyAlgorithm,
  CertKeyUsageType,
  CertSignatureAlgorithm,
  CertSubjectAlternativeNameType,
  TAltNameEntry
} from "../certificate-common/certificate-constants";
import { TRequestCustomExtension } from "../certificate-common/certificate-extension-fns";
import { TCertificateIssuanceCaller } from "../certificate-common/certificate-permission-fns";
import { EnrollmentType } from "../certificate-profile/certificate-profile-types";

export type { TAltNameEntry };

export type TIssueCertificateFromProfileDTO = {
  profileId: string;
  certificateRequest: {
    commonName?: string;
    organization?: string;
    organizationalUnit?: string;
    country?: string;
    state?: string;
    locality?: string;
    domainComponents?: string[];
    keyUsages?: CertKeyUsageType[];
    extendedKeyUsages?: CertExtendedKeyUsageType[];
    altNames?: Array<{
      type: CertSubjectAlternativeNameType;
      value: string;
    }>;
    validity: {
      ttl: string;
    };
    notBefore?: Date;
    notAfter?: Date;
    signatureAlgorithm?: string;
    keyAlgorithm?: string;
    basicConstraints?: {
      isCA: boolean;
      pathLength?: number;
    };
    customExtensions?: TRequestCustomExtension[];
  };
  metadata?: Array<{ key: string; value: string }>;
  removeRootsFromChain?: boolean;
  applicationId?: string;
  auditLogInfo?: AuditLogInfo;
} & TActorInput;

export type TSignCertificateFromProfileDTO = {
  profileId: string;
  csr: string;
  validity: {
    ttl: string;
  };
  notBefore?: Date;
  notAfter?: Date;
  enrollmentType: EnrollmentType;
  metadata?: Array<{ key: string; value: string }>;
  removeRootsFromChain?: boolean;
  basicConstraints?: {
    isCA: boolean;
    pathLength?: number;
  };
  applicationId?: string;
  acmeOrderId?: string;
  auditLogInfo?: AuditLogInfo;
  issuanceOperation?: CertificateIssuanceOperation;
  originalCertificateId?: string;
  issuerNameOverride?: TIssuerNameOverride;
  additionalExtensions?: TIssuerAddedExtension[];
  onCertificateRequestPersisted?: (certificateRequest: { id: string; createdAt: Date }, tx: Knex) => Promise<void>;
  renewalCommonNameSanTypes?: CertSubjectAlternativeNameType[];
} & TCertificateIssuanceCaller;

export type TOrderCertificateFromProfileDTO = {
  profileId: string;
  certificateOrder: {
    altNames: Array<{
      type: CertSubjectAlternativeNameType;
      value: string;
    }>;
    validity: {
      ttl: string;
    };
    commonName?: string;
    keyUsages?: CertKeyUsageType[];
    extendedKeyUsages?: CertExtendedKeyUsageType[];
    notBefore?: Date;
    notAfter?: Date;
    signatureAlgorithm?: string;
    keyAlgorithm?: string;
    template?: string;
    csr?: string;
    basicConstraints?: {
      isCA: boolean;
      pathLength?: number;
    };
    organization?: string;
    organizationalUnit?: string;
    country?: string;
    state?: string;
    locality?: string;
    customExtensions?: TRequestCustomExtension[];
  };
  metadata?: Array<{ key: string; value: string }>;
  removeRootsFromChain?: boolean;
  applicationId?: string;
  auditLogInfo?: AuditLogInfo;
} & TActorInput;

export type TRequestCertificateDTO = {
  profileId: string;
  applicationId?: string;
  csr?: string;
  attributes?: z.infer<typeof certificateAttributesSchema> & { notBefore?: string; notAfter?: string };
  metadata?: Array<{ key: string; value: string }>;
  removeRootsFromChain?: boolean;
  auditLogInfo?: AuditLogInfo;
} & TActorInput;

export type TCertificateIssuanceResponse = {
  status: CertificateRequestStatus;
  applicationId?: string | null;
  applicationName?: string | null;
  certificateRequestId: string;
  projectId: string;
  profileName: string;
  commonName?: string;
  certificate?: string;
  issuingCaCertificate?: string;
  certificateChain?: string;
  privateKey?: string;
  serialNumber?: string;
  certificateId?: string;
  message?: string;
  changedAttributes?: TRenewalAuditChange[];
};

export type TCertificateIssuedResponse = TCertificateIssuanceResponse & {
  status: CertificateRequestStatus.ISSUED;
  certificate: string;
  issuingCaCertificate: string;
  certificateChain: string;
  serialNumber: string;
  certificateId: string;
};

export type TCertificatePendingApprovalResponse = TCertificateIssuanceResponse & {
  status: CertificateRequestStatus.PENDING_APPROVAL;
};

export enum CertificateRenewalKeySource {
  New = "new",
  Reuse = "reuse",
  Csr = "csr"
}

export type TRenewalAuditChange = {
  field: keyof TRenewalAttributes;
  from: string;
  to: string;
};

export type TRenewalAttributes = {
  commonName?: string | null;
  organization?: string | null;
  organizationalUnit?: string | null;
  country?: string | null;
  state?: string | null;
  locality?: string | null;
  domainComponents?: string[] | null;
  altNames?: Array<{
    type: CertSubjectAlternativeNameType;
    value: string;
  }>;
  keyUsages?: CertKeyUsageType[];
  extendedKeyUsages?: CertExtendedKeyUsageType[];
  signatureAlgorithm?: CertSignatureAlgorithm;
  keyAlgorithm?: CertKeyAlgorithm;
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
  removeRootsFromChain?: boolean;
  certificateRequestId?: string;
  renewalKeySource?: CertificateRenewalKeySource;
  csr?: string;
  attributes?: TRenewalAttributes;
  externalConfiguration?: {
    reissue?: boolean;
  };
  auditLogInfo?: AuditLogInfo;
} & TActorInput;

// The renewal queue renews on nobody's behalf and skips authz; every other caller passes its actor.
export type TRenewCertificateInput = Omit<TRenewCertificateDTO, "certificateRequestId" | "actor"> &
  (
    | { internal: true; actor?: undefined; organizationId?: string }
    | { internal?: false; actor: TActorContext; organizationId?: undefined }
  );

export type TUpdateRenewalConfigDTO = {
  certificateId: string;
  renewBeforeDays: number;
} & TActorInput;

export type TDisableRenewalConfigDTO = {
  certificateId: string;
} & TActorInput;

export type TRenewalConfigResponse = {
  applicationId?: string | null;
  applicationName?: string | null;
  projectId: string;
  renewBeforeDays: number;
  commonName: string;
};

export type TDisableRenewalResponse = {
  applicationId?: string | null;
  applicationName?: string | null;
  projectId: string;
  commonName: string;
};

export type TUpdateCertificateDTO = {
  certificateId: string;
  metadata?: Array<{ key: string; value: string }>;
} & TActorInput;

export type TIssuerAddedExtension = {
  oid: string;
  critical: boolean;
  value: Buffer;
};

export type TIssuerNameOverride = {
  commonName?: string;
  altNames: TAltNameEntry[];
};
