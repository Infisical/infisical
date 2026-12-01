import { format } from "date-fns";
import ms from "ms";

import { ApprovalPolicyType } from "@app/hooks/api/approvalPolicies/types";
import { TApprovalRequest } from "@app/hooks/api/approvalRequests/types";
import { ActorType } from "@app/hooks/api/auditLogs/enums";
import { CaType } from "@app/hooks/api/ca/enums";
import { getEnrollmentTypeName } from "@app/hooks/api/certificates/constants";
import { CertificateIssuerKind, CertSource, CertStatus } from "@app/hooks/api/certificates/enums";
import { TCertificateSource } from "@app/hooks/api/certificates/types";
import {
  PkiApplicationResourceActions,
  PkiApplicationResourceSub
} from "@app/hooks/api/pkiApplications/types";
import { Project } from "@app/hooks/api/projects/types";

import { getCertManagerLink } from "../../cert-manager-link";

export const getCertSourceLabel = (source: TCertificateSource): string => {
  switch (source) {
    case CertSource.Discovered:
      return "Discovered";
    case CertSource.Imported:
      return "Imported";
    case CertSource.Issued:
    default:
      return "Managed";
  }
};

export const DELETED_CERTIFICATE_NO_ACTIONS = "No actions are available for a deleted certificate.";

export const RENEWAL_UNAVAILABLE_NO_PROFILE =
  "Renewal is unavailable because the certificate profile this certificate was issued from no longer exists.";

type TRenewNowCertificate = {
  profileId?: string | null;
  isRenewedByClient?: boolean;
  enrollmentType?: string | null;
};

export const getRenewNowState = ({
  certificate,
  canRenew,
  permissionBlockedReason
}: {
  certificate: TRenewNowCertificate;
  canRenew: boolean;
  permissionBlockedReason?: string;
}): { isDisabled: boolean; reason?: string } => {
  if (!certificate.profileId) return { isDisabled: true, reason: RENEWAL_UNAVAILABLE_NO_PROFILE };
  if (certificate.isRenewedByClient && certificate.enrollmentType) {
    return {
      isDisabled: true,
      reason: `${getEnrollmentTypeName(certificate.enrollmentType)} certificates can't be renewed here. The client that requested the certificate renews it.`
    };
  }
  return { isDisabled: !canRenew, reason: permissionBlockedReason };
};

type TApplicationAbility = {
  can: (action: string, subjectType: string) => boolean;
};

export type TApplicationCertificateAccess = {
  canRenew: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canRevoke: boolean;
  canManagePkiSyncs: boolean;
  renewBlockedReason?: string;
  editBlockedReason?: string;
  editMetadataBlockedReason?: string;
  revokeBlockedReason?: string;
  deleteBlockedReason?: string;
  managePkiSyncsBlockedReason?: string;
};

// The backend checks only the application role for a certificate that belongs to an application,
// and gives a project admin who is not a member read access alone, so project permissions must not
// unlock these actions. Without Delete, revoking only opens an approval request, which the backend
// refuses unless a revocation policy covers the certificate's profile.
export const getApplicationCertificateAccess = ({
  applicationName,
  permission,
  isRevocationApprovalRequired = false
}: {
  applicationName: string;
  permission?: TApplicationAbility;
  isRevocationApprovalRequired?: boolean;
}): TApplicationCertificateAccess => {
  const can = (
    action: PkiApplicationResourceActions,
    subjectType: PkiApplicationResourceSub = PkiApplicationResourceSub.Certificates
  ) => Boolean(permission?.can(action, subjectType));
  const canEdit = can(PkiApplicationResourceActions.Edit);
  const canDelete = can(PkiApplicationResourceActions.Delete);
  const canRenew = can(PkiApplicationResourceActions.Create) && canEdit;
  const canRevoke =
    canDelete ||
    (isRevocationApprovalRequired && can(PkiApplicationResourceActions.RequestRevocation));
  const canManagePkiSyncs = can(
    PkiApplicationResourceActions.Edit,
    PkiApplicationResourceSub.PkiSyncs
  );

  // Until the ability loads the actions stay disabled without blaming a role.
  if (!permission) return { canRenew, canEdit, canDelete, canRevoke, canManagePkiSyncs };

  const operatorOrAdmin = `You need the Operator or Admin role on ${applicationName}`;
  const admin = `You need the Admin role on ${applicationName}`;

  return {
    canRenew,
    canEdit,
    canDelete,
    canRevoke,
    canManagePkiSyncs,
    renewBlockedReason: canRenew ? undefined : `${operatorOrAdmin} to renew this certificate.`,
    editBlockedReason: canEdit
      ? undefined
      : `${operatorOrAdmin} to change auto-renewal for this certificate.`,
    editMetadataBlockedReason: canEdit
      ? undefined
      : `${operatorOrAdmin} to edit this certificate's metadata.`,
    revokeBlockedReason: canRevoke
      ? undefined
      : `${isRevocationApprovalRequired ? operatorOrAdmin : admin} to revoke this certificate.`,
    deleteBlockedReason: canDelete ? undefined : `${admin} to delete this certificate.`,
    managePkiSyncsBlockedReason: canManagePkiSyncs
      ? undefined
      : `${admin} to manage PKI syncs for this certificate.`
  };
};

export const PENDING_REVOCATION_REASON =
  "A revocation of this certificate is already waiting for approval.";

export const REPLACEABLE_REVOCATION_REASON =
  "Not enough of the approvers on this certificate's revocation request can still approve it. Once the revocation policy has approvers who can approve, revoking the certificate again replaces the request.";

// Without `from: "root-requests"` the sidebar opens the legacy Approvals submenu, which doesn't list
// revocation requests. The Approval Requests inbox links the same way.
export const getPendingRevocationRequestLink = (
  project: Pick<Project, "id" | "type" | "orgId">,
  approvalRequestId: string
) =>
  getCertManagerLink(project, `approvals/${approvalRequestId}`, {
    policyType: ApprovalPolicyType.CertRevocation,
    from: "root-requests"
  });

// With no revocation policy covering the certificate, revoking skips approval, so a pending request
// is no reason to block it. A revoked certificate's request can no longer revoke anything (a DigiCert
// sync can revoke one while its request is pending), so it is not shown at all. A request its
// approvers can no longer approve is replaced when the certificate is revoked again.
export const getPendingRevocationState = ({
  pendingRequest,
  isRevoked,
  isRevocationApprovalRequired
}: {
  pendingRequest?: Pick<TApprovalRequest, "approversCanNoLongerApprove">;
  isRevoked: boolean;
  isRevocationApprovalRequired: boolean;
}) => {
  const isPending = Boolean(pendingRequest) && !isRevoked;
  const blocksRevoke = isPending && isRevocationApprovalRequired;
  const isReplaceable = blocksRevoke && Boolean(pendingRequest?.approversCanNoLongerApprove);

  return {
    isPending,
    revokeBlockedReason: blocksRevoke && !isReplaceable ? PENDING_REVOCATION_REASON : undefined,
    revokeReplacesRequestReason: isReplaceable ? REPLACEABLE_REVOCATION_REASON : undefined
  };
};

type TCertificateRenewalPreview = {
  profileId?: string | null;
  source?: string | null;
};

export const isManagedCertificate = (certificate: TCertificateRenewalPreview) =>
  (certificate.source ?? CertSource.Issued) === CertSource.Issued;

type TCertificateStatusSource = {
  status?: string | null;
  notAfter: string;
  renewedByCertificateId?: string | null;
  deletedAt?: string | null;
};

export const getCertificateDisplayStatus = (certificate: TCertificateStatusSource) => {
  if (certificate.deletedAt) {
    return { status: CertStatus.DELETED, label: "Deleted", variant: "neutral" as const };
  }

  if (certificate.status === CertStatus.REVOKED) {
    return { status: CertStatus.REVOKED, label: "Revoked", variant: "danger" as const };
  }

  if (new Date(certificate.notAfter) < new Date()) {
    return { status: CertStatus.EXPIRED, label: "Expired", variant: "danger" as const };
  }

  if (certificate.renewedByCertificateId) {
    return { status: CertStatus.RENEWED, label: "Renewed", variant: "neutral" as const };
  }

  return { status: CertStatus.ACTIVE, label: "Active", variant: "success" as const };
};

type TCertificateDeletedBySource = {
  deletedByActorType?: ActorType | null;
  deletedByActorName?: string | null;
};

export const getCertificateDeletedBySummary = (certificate: TCertificateDeletedBySource) => {
  if (certificate.deletedByActorName) return certificate.deletedByActorName;

  if (certificate.deletedByActorType === ActorType.PLATFORM) return "Certificate cleanup";

  return certificate.deletedByActorType === ActorType.IDENTITY ? "A machine identity" : "A user";
};

// An ACME server identifies the certificate to revoke by the certificate itself, which deletion removes. caType is
// the CA's provider type from the CA list, which needs CA read access an application admin may lack; an internal
// issuer is never ACME, so the certificate's own issuer kind stands in when the provider type is unknown. Otherwise
// an unknown provider may be ACME, so revocation after deletion isn't offered.
export const canRevokeAfterDeletion = (
  certificate: {
    source?: string | null;
    profileId?: string | null;
    caType?: CertificateIssuerKind | null;
  },
  caType?: string | null
) => {
  const providerType =
    caType ?? (certificate.caType === CertificateIssuerKind.Internal ? CaType.INTERNAL : undefined);
  return (
    Boolean(providerType) &&
    providerType !== CaType.ACME &&
    !(
      certificate.source === CertSource.Imported &&
      Boolean(certificate.profileId) &&
      providerType === CaType.INTERNAL
    )
  );
};

type TCertificateDeletionSource = {
  status?: string | null;
  notAfter: string;
  hasPrivateKey?: boolean;
};

export type TCertificateHoldingSync = {
  isAutoSyncEnabled: boolean;
  syncOptions?: { canRemoveCertificates?: boolean } | null;
};

export const isRemovedFromSyncDestination = (sync: TCertificateHoldingSync) =>
  sync.isAutoSyncEnabled && Boolean(sync.syncOptions?.canRemoveCertificates);

const getCertificateTrustWarning = (
  certificate: TCertificateDeletionSource | undefined,
  canRevoke: boolean,
  isRevocableAfterDeletion: boolean
) => {
  if (
    !certificate ||
    certificate.status === CertStatus.REVOKED ||
    new Date(certificate.notAfter) <= new Date()
  ) {
    return "";
  }

  const expiresOn = format(new Date(certificate.notAfter), "yyyy-MM-dd");
  if (!canRevoke) return ` It stays valid until ${expiresOn}.`;
  if (isRevocableAfterDeletion) return ` It stays trusted until ${expiresOn} unless you revoke it.`;
  return " Infisical can't revoke it once deleted, so revoke it first if clients should stop trusting it.";
};

export const getCertificateDeletionWarning = (
  certificate?: TCertificateDeletionSource,
  canRevoke = false,
  isRevocableAfterDeletion = true
) => {
  const removed =
    certificate?.hasPrivateKey === false
      ? "This removes the certificate."
      : "This removes the certificate and its private key.";

  return `${removed}${getCertificateTrustWarning(certificate, canRevoke, isRevocableAfterDeletion)} This cannot be undone.`;
};

// Without the private key, Infisical renews on the existing key pair only from a CSR it holds for it, and
// only when the backend says that CSR can be renewed from (API-enrolled, and a CA that issues from a CSR).
export const canRenewOnExistingKeyPair = (certificate: {
  hasPrivateKey?: boolean;
  canRenewFromCsr?: boolean;
}): boolean => certificate.hasPrivateKey !== false || Boolean(certificate.canRenewFromCsr);

export const isExpiringWithinOneDay = (notAfter: string): boolean => {
  const expiryDate = new Date(notAfter);
  const now = new Date();
  const oneDayFromNow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  return expiryDate <= oneDayFromNow;
};

export const getCertValidUntilBadgeDetails = (notAfter: string) => {
  const currentDate = new Date().getTime();
  const notAfterDate = new Date(notAfter).getTime();
  const diffInMs = notAfterDate - currentDate;

  let variant: "success" | "warning" | "danger" = "success";
  let label = "Healthy";

  if (diffInMs > ms("60d")) {
    variant = "success";
  } else if (diffInMs > ms("30d")) {
    variant = "warning";
  } else {
    variant = "danger";
  }

  if (diffInMs > ms("60d")) {
    label = "Healthy";
  } else if (diffInMs > ms("0d")) {
    label = `Expires in ${ms(diffInMs)}`;
  } else {
    label = "Expired";
  }

  return { variant, label };
};
