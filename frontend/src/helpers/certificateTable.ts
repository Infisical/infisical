import { format } from "date-fns";
import ms from "ms";

import { getCertificateLabel } from "@app/helpers/certificateDisplay";
import { getCertManagerLink } from "@app/helpers/certManagerLink";
import {
  ApprovalPolicyType,
  TCertificateActionPolicyType
} from "@app/hooks/api/approvalPolicies/types";
import { TApprovalRequest } from "@app/hooks/api/approvalRequests/types";
import { ActorType } from "@app/hooks/api/auditLogs/enums";
import { CaType } from "@app/hooks/api/ca/enums";
import { getEnrollmentTypeName } from "@app/hooks/api/certificates/constants";
import {
  CertificateChangeVia,
  CertificateIssuerKind,
  CertSource,
  CertStatus
} from "@app/hooks/api/certificates/enums";
import {
  CertificateDeletionStatus,
  TCertificateExternalMetadata,
  TCertificateSource,
  TDeleteCertResponse
} from "@app/hooks/api/certificates/types";
import {
  PkiApplicationResourceActions,
  PkiApplicationResourceSub
} from "@app/hooks/api/pkiApplications/types";
import { Project } from "@app/hooks/api/projects/types";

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

// canDelete and canRevoke count asking for approval when a policy covers the certificate.
// hasDeletePermission is the Delete action alone, which reissuing needs to revoke the current
// certificate.
export type TApplicationCertificateAccess = {
  canRenew: boolean;
  canEdit: boolean;
  hasDeletePermission: boolean;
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
// unlock these actions. Without Delete, revoking or deleting only opens an approval request, which
// the backend refuses unless a revocation or deletion policy covers the certificate's profile.
export const getApplicationCertificateAccess = ({
  applicationName,
  permission,
  isRevocationApprovalRequired = false,
  isDeletionApprovalRequired = false
}: {
  applicationName: string;
  permission?: TApplicationAbility;
  isRevocationApprovalRequired?: boolean;
  isDeletionApprovalRequired?: boolean;
}): TApplicationCertificateAccess => {
  const can = (
    action: PkiApplicationResourceActions,
    subjectType: PkiApplicationResourceSub = PkiApplicationResourceSub.Certificates
  ) => Boolean(permission?.can(action, subjectType));
  const canEdit = can(PkiApplicationResourceActions.Edit);
  const hasDeletePermission = can(PkiApplicationResourceActions.Delete);
  const canRenew = can(PkiApplicationResourceActions.Create) && canEdit;
  const canDelete =
    hasDeletePermission ||
    (isDeletionApprovalRequired && can(PkiApplicationResourceActions.RequestDeletion));
  const canRevoke =
    hasDeletePermission ||
    (isRevocationApprovalRequired && can(PkiApplicationResourceActions.RequestRevocation));
  const canManagePkiSyncs = can(
    PkiApplicationResourceActions.Edit,
    PkiApplicationResourceSub.PkiSyncs
  );

  // Until the ability loads the actions stay disabled without blaming a role.
  if (!permission) {
    return { canRenew, canEdit, hasDeletePermission, canDelete, canRevoke, canManagePkiSyncs };
  }

  const operatorOrAdmin = `You need the Operator or Admin role on ${applicationName}`;
  const admin = `You need the Admin role on ${applicationName}`;

  return {
    canRenew,
    canEdit,
    hasDeletePermission,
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
    deleteBlockedReason: canDelete
      ? undefined
      : `${isDeletionApprovalRequired ? operatorOrAdmin : admin} to delete this certificate.`,
    managePkiSyncsBlockedReason: canManagePkiSyncs
      ? undefined
      : `${admin} to manage PKI syncs for this certificate.`
  };
};

type TCertificateActionTarget = {
  status?: string | null;
  deletedAt?: string | null;
  profileName?: string | null;
};

export const CERTIFICATE_ACTION_APPROVALS: Record<
  TCertificateActionPolicyType,
  {
    noun: string;
    pastParticiple: string;
    pendingLabel: string;
    pendingReason: string;
    replaceableReason: string;
    isDone: (certificate: TCertificateActionTarget) => boolean;
  }
> = {
  [ApprovalPolicyType.CertRevocation]: {
    noun: "revocation",
    pastParticiple: "revoked",
    pendingLabel: "Revocation Pending",
    pendingReason: "A revocation of this certificate is already waiting for approval.",
    replaceableReason:
      "Not enough of the approvers on this certificate's revocation request can still approve it. Once every step of the revocation policy has as many approvers who can approve as it requires, revoking the certificate again replaces the request.",
    isDone: (certificate) => certificate.status === CertStatus.REVOKED
  },
  [ApprovalPolicyType.CertDeletion]: {
    noun: "deletion",
    pastParticiple: "deleted",
    pendingLabel: "Deletion Pending",
    pendingReason: "A deletion of this certificate is already waiting for approval.",
    replaceableReason:
      "Not enough of the approvers on this certificate's deletion request can still approve it. Once every step of the deletion policy has as many approvers who can approve as it requires, deleting the certificate again replaces the request.",
    isDone: (certificate) => Boolean(certificate.deletedAt)
  }
};

// Without `from: "root-requests"` the sidebar opens the legacy Approvals submenu, which doesn't list
// revocation or deletion requests. The Approval Requests inbox links the same way.
export const getPendingRequestLink = (
  project: Pick<Project, "id" | "type" | "orgId">,
  policyType: TCertificateActionPolicyType,
  approvalRequestId: string
) =>
  getCertManagerLink(project, `approvals/${approvalRequestId}`, {
    policyType,
    from: "root-requests"
  });

// With no policy covering the certificate, the action skips approval, so a pending request is no
// reason to block it. Once the action is done its request can't do anything (a DigiCert sync can
// revoke a certificate while its request is pending), so it is not shown at all. A request its
// approvers can no longer approve is replaced when the action is taken again.
export const getCertificateActionApproval = ({
  policyType,
  certificate,
  pendingRequest,
  policyProfileNames
}: {
  policyType: TCertificateActionPolicyType;
  certificate: TCertificateActionTarget;
  pendingRequest?: Pick<TApprovalRequest, "approversCanNoLongerApprove">;
  policyProfileNames?: Set<string>;
}) => {
  const action = CERTIFICATE_ACTION_APPROVALS[policyType];
  const isApprovalRequired = Boolean(
    certificate.profileName && policyProfileNames?.has(certificate.profileName)
  );
  const isPending = Boolean(pendingRequest) && !action.isDone(certificate);
  const blocksAction = isPending && isApprovalRequired;
  const isReplaceable = blocksAction && Boolean(pendingRequest?.approversCanNoLongerApprove);

  return {
    isApprovalRequired,
    isPending,
    // Coverage is unknown while the policy list loads or when it can't be read, and the server may still hold the
    // action then, so the note stays until the list shows no policy covers the certificate.
    showsPendingNote: isPending && (isApprovalRequired || policyProfileNames === undefined),
    pendingLabel: action.pendingLabel,
    blockedReason: blocksAction && !isReplaceable ? action.pendingReason : undefined,
    replacesRequestReason: isReplaceable ? action.replaceableReason : undefined
  };
};

export type TCertificateActionApproval = ReturnType<typeof getCertificateActionApproval>;

export const getCertificateActionMenuState = ({
  canAct,
  approval,
  accessBlockedReason,
  unavailableReason
}: {
  canAct: boolean;
  approval: TCertificateActionApproval;
  accessBlockedReason?: string;
  unavailableReason?: string;
}) => {
  if (unavailableReason)
    return { isDisabled: true, isDisabledFocusable: true, reason: unavailableReason };
  const blockedReason = approval.blockedReason ?? accessBlockedReason;
  return {
    isDisabled: !canAct || Boolean(approval.blockedReason),
    isDisabledFocusable: Boolean(blockedReason),
    reason: blockedReason ?? approval.replacesRequestReason
  };
};

export const getCertificateDeletionToast = ({ status }: TDeleteCertResponse) =>
  status === CertificateDeletionStatus.PendingApproval
    ? "Deletion requested. The certificate isn't deleted until the request is approved."
    : "Successfully deleted certificate";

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

type TCertificateChange = {
  actorType?: ActorType | null;
  actorId?: string | null;
  actorName?: string | null;
  via?: CertificateChangeVia | null;
};

const CERTIFICATE_CHANGE_CLIENT_LABELS: Partial<Record<CertificateChangeVia, string>> = {
  [CertificateChangeVia.Ui]: "UI",
  [CertificateChangeVia.Api]: "API",
  [CertificateChangeVia.Terraform]: "Terraform",
  [CertificateChangeVia.Cli]: "CLI",
  [CertificateChangeVia.Sdk]: "SDK",
  [CertificateChangeVia.KubernetesOperator]: "Kubernetes Operator",
  [CertificateChangeVia.Mcp]: "MCP",
  [CertificateChangeVia.ApprovalRequest]: "approval request"
};

// Changes Infisical or an enrollment client made, which no user or machine identity asked for in Infisical.
const CERTIFICATE_CHANGE_SYSTEM_LABELS: Partial<
  Record<CertificateChangeVia, { actor: string; detail?: string }>
> = {
  [CertificateChangeVia.AutoRenewal]: { actor: "Auto-renewal" },
  [CertificateChangeVia.ExpiredCertificateCleanup]: { actor: "Expired certificate cleanup" },
  [CertificateChangeVia.MicrosoftIntune]: { actor: "Microsoft Intune" },
  [CertificateChangeVia.CertificateAuthority]: {
    actor: "Certificate authority",
    detail: "Revoked outside Infisical"
  },
  [CertificateChangeVia.CodeSigningCleanup]: {
    actor: "Code signing cleanup",
    detail: "Unused signer certificate"
  },
  [CertificateChangeVia.Est]: { actor: "EST client" },
  [CertificateChangeVia.Scep]: { actor: "SCEP client" },
  [CertificateChangeVia.MicrosoftAutoenrollment]: { actor: "Microsoft Autoenrollment" },
  [CertificateChangeVia.ApprovalRequest]: { actor: "Approval request" }
};

// A revocation the certificate authority made outside Infisical is dated when Infisical found it unless OCSP gave the
// real time, so its time may be late.
export const getRevokedAtNote = (revokedVia?: CertificateChangeVia | null) =>
  revokedVia === CertificateChangeVia.CertificateAuthority
    ? "May be later than the actual revocation. This certificate was revoked at the certificate authority, outside Infisical. Unless the certificate authority reported the exact time, this is when Infisical found the revocation."
    : null;

// Who revoked, renewed or deleted a certificate and how. Null when the change wasn't recorded, which is the case for
// changes made before Infisical recorded them.
export const getCertificateChangeSummary = ({
  actorType,
  actorId,
  actorName,
  via
}: TCertificateChange): {
  actor: string;
  // Set for a user or machine identity, which the page marks with an icon rather than words. The ID tells apart two
  // accounts that share a display name.
  actorKind?: "user" | "machine-identity";
  actorId?: string;
  detail?: string;
} | null => {
  if (actorType === ActorType.USER || actorType === ActorType.IDENTITY) {
    const isIdentity = actorType === ActorType.IDENTITY;
    const client = via ? CERTIFICATE_CHANGE_CLIENT_LABELS[via] : undefined;
    return {
      actor: actorName || (isIdentity ? "A machine identity" : "A user"),
      actorKind: isIdentity ? "machine-identity" : "user",
      ...(actorId && { actorId }),
      ...(client && { detail: `via ${client}` })
    };
  }

  const system = via ? CERTIFICATE_CHANGE_SYSTEM_LABELS[via] : undefined;
  if (system) return system;

  // Expired certificate cleanup deleted rows before deletions recorded how they happened.
  if (actorType === ActorType.PLATFORM) return { actor: "Certificate cleanup" };

  return null;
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

export const getCertificateDeletionTitle = (certificate: {
  commonName: string;
  altNames?: string | null;
  friendlyName?: string | null;
  serialNumber: string;
}) =>
  `Delete Certificate ${getCertificateLabel(certificate, certificate.serialNumber.toUpperCase())}?`;

export const getCertificateDeletionWarning = (
  certificate?: TCertificateDeletionSource,
  canRevoke = false,
  isRevocableAfterDeletion = true,
  isApprovalRequired = false
) => {
  const removed =
    certificate?.hasPrivateKey === false
      ? "this removes the certificate"
      : "this removes the certificate and its private key";
  const trustWarning = getCertificateTrustWarning(certificate, canRevoke, isRevocableAfterDeletion);

  if (isApprovalRequired) {
    return `Confirming creates an approval request. Once it's approved, ${removed}, which can't be undone.${trustWarning}`;
  }
  return `${removed.charAt(0).toUpperCase()}${removed.slice(1)}.${trustWarning} This cannot be undone.`;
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

export const getProviderReference = (
  metadata?: TCertificateExternalMetadata | null
): {
  caType: TCertificateExternalMetadata["type"];
  provider: string;
  references: { label: string; value: string; copyLabel?: string }[];
} | null => {
  if (!metadata) return null;

  switch (metadata.type) {
    case CaType.DIGICERT:
      return {
        caType: metadata.type,
        provider: "DigiCert CertCentral",
        references: [
          { label: "DigiCert Order ID", value: String(metadata.orderId) },
          ...(metadata.certificateId !== undefined
            ? [{ label: "DigiCert Certificate ID", value: String(metadata.certificateId) }]
            : [])
        ]
      };
    case CaType.GODADDY:
      return {
        caType: metadata.type,
        provider: "GoDaddy",
        references: [{ label: "Certificate ID", value: metadata.certificateId }]
      };
    case CaType.ZEROSSL:
      return {
        caType: metadata.type,
        provider: "ZeroSSL",
        references: [{ label: "Certificate ID", value: metadata.certificateId }]
      };
    case CaType.AWS_ACM_PUBLIC_CA:
      return {
        caType: metadata.type,
        provider: "AWS ACM Public CA",
        references: [{ label: "Certificate ARN", value: metadata.arn }]
      };
    case CaType.GCP_CAS:
      return {
        caType: metadata.type,
        provider: "Google Cloud CA Service",
        references: [
          {
            label: "Certificate Resource Name",
            value: metadata.certificateName,
            copyLabel: "Copy certificate resource name"
          }
        ]
      };
    default:
      return null;
  }
};
