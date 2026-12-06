import { TActorInput } from "@app/lib/types";
import { TStoredCertificateChange } from "@app/services/certificate-common/certificate-change-attribution";
import { TResolvedCustomExtension } from "@app/services/certificate-common/certificate-extension-fns";
import { TCertificateIssuanceCaller } from "@app/services/certificate-common/certificate-permission-fns";

import {
  CaOperationFailureStage,
  CertificateIssuanceOperation,
  CertificateRequestStatus
} from "../certificate-common/certificate-constants";
import { EnrollmentType } from "../certificate-profile/certificate-profile-types";

export { CertificateRequestStatus };

export type TSubjectAlternativeName = {
  type: string;
  value: string;
};

export type TCreateCertificateRequestDTO = {
  projectId: string;
  profileId?: string;
  applicationId?: string;
  caId?: string;
  csr?: string;
  commonName?: string;
  altNames?: TSubjectAlternativeName[];
  keyUsages?: string[];
  extendedKeyUsages?: string[];
  notBefore?: Date;
  notAfter?: Date;
  keyAlgorithm?: string;
  signatureAlgorithm?: string;
  metadata?: string;
  status: CertificateRequestStatus;
  certificateId?: string;
  acmeOrderId?: string;
  customExtensions?: TResolvedCustomExtension[];
  basicConstraints?: {
    isCA: boolean;
    pathLength?: number;
  };
  ttl?: string;
  enrollmentType?: EnrollmentType;
  organization?: string;
  organizationalUnit?: string;
  country?: string;
  state?: string;
  locality?: string;
  domainComponents?: string[];
  // Who asked for the certificate and how, shown on the certificate it renews.
  requestedBy?: TStoredCertificateChange;
} & (
  | { internal: true; actor?: undefined; enrollment?: undefined }
  | (TCertificateIssuanceCaller & { internal?: false })
);

export type TGetCertificateRequestDTO = TActorInput & {
  projectId: string;
  certificateRequestId: string;
};

export type TGetCertificateFromRequestDTO = TActorInput & {
  certificateRequestId: string;
};

export type TUpdateCertificateRequestStatusDTO = {
  certificateRequestId: string;
  status: CertificateRequestStatus;
  errorMessage?: string;
  operation?: CertificateIssuanceOperation;
  originalCertificateId?: string;
  error?: unknown;
  // Defaults to the CA, since background jobs mostly fail while calling it.
  failureStage?: CaOperationFailureStage;
};

export type TAttachCertificateToRequestDTO = {
  certificateRequestId: string;
  certificateId: string;
};

export type TListCertificateRequestsDTO = TActorInput & {
  projectId: string;
  offset?: number;
  limit?: number;
  search?: string;
  status?: CertificateRequestStatus;
  fromDate?: Date;
  toDate?: Date;
  profileIds?: string[];
  applicationId?: string;
  sortBy?: string;
  sortOrder?: "asc" | "desc";
  metadataFilter?: Array<{ key: string; value?: string }>;
};
