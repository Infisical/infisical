import { useState } from "react";
import { subject } from "@casl/ability";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Tooltip } from "@infisical/cipher/ui/tooltip";

import {
  ProjectPermissionCertificateActions,
  ProjectPermissionPkiSyncActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  canRevokeAfterDeletion,
  DELETED_CERTIFICATE_NO_ACTIONS,
  getCertificateDeletionWarning,
  getApplicationCertificateAccess,
  getCertificateActionApproval,
  getCertificateDisplayStatus,
  isExpiringWithinOneDay,
  isManagedCertificate,
  RENEWAL_UNAVAILABLE_NO_PROFILE
} from "@app/helpers/certificateTable";
import {
  getTabCertManagerProjectId,
  resolveCertManagerProjectId
} from "@app/helpers/certManagerActiveProject";
import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  type TCertificateActionPolicyType
} from "@app/hooks/api/approvalPolicies/types";
import { ApprovalRequestStatus } from "@app/hooks/api/approvalRequests/types";
import { CA_CANNOT_REVOKE_REASON, getCaRevokeBlockedReason } from "@app/hooks/api/ca/constants";
import type { TUnifiedCertificateAuthority } from "@app/hooks/api/ca/types";
import { crlReasons } from "@app/hooks/api/certificates/constants";
import { CertSource, CertStatus, CrlReason } from "@app/hooks/api/certificates/enums";
import {
  CertificateDeletionStatus,
  CertificateRevocationStatus,
  type TCertificate
} from "@app/hooks/api/certificates/types";

import { useProjectPermission } from "../../access/permissions";
import { failed, saved, toast } from "../../access/toast";
import { RESTRICTED } from "../../access/ui";
import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { orgHref } from "../../links";
import { CertificateSyncImpact, useCertificateHoldingSyncs } from "./certificate-sync-impact";

export const daysLeft = (date: string) =>
  Math.round((new Date(date).getTime() - Date.now()) / 864e5);
export const shortDate = (date?: string | null) => (date ? date.slice(0, 10) : "None");

export const certificateName = (cert: TCertificate) =>
  cert.commonName || cert.altNames?.split(",")[0]?.trim() || cert.friendlyName || "Certificate";

export const altNamesOf = (cert: TCertificate) =>
  (cert.altNames || cert.subjectAltNames || "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);

const statusTone: Record<CertStatus, "ok" | "bad" | "soft" | "outline"> = {
  [CertStatus.ACTIVE]: "ok",
  [CertStatus.EXPIRED]: "bad",
  [CertStatus.REVOKED]: "bad",
  [CertStatus.RENEWED]: "soft",
  [CertStatus.DELETED]: "outline"
};

const useCertificateActionApproval = (
  policyType: TCertificateActionPolicyType,
  applicationId?: string | null
) => {
  const approvals = useV4Adapter("approvalRequests");
  const { data: pending } = approvals.usePendingCertificateActions(policyType, applicationId);
  const { data: profileNames } = approvals.useCertificateActionPolicyProfileNames(
    policyType,
    applicationId
  );
  return (cert: TCertificate) => {
    const pendingRequest = pending?.get(cert.id);
    const approval = getCertificateActionApproval({
      policyType,
      certificate: cert,
      pendingRequest,
      policyProfileNames: profileNames
    });
    return {
      policyType,
      isApprovalRequired: approval.isApprovalRequired,
      requestId: pendingRequest?.id,
      isPending: approval.isPending,
      showsPendingNote: approval.showsPendingNote,
      blockedReason: approval.blockedReason,
      replacesRequestReason: approval.replacesRequestReason
    };
  };
};

export const useCertificateApprovals = (applicationId?: string | null) => {
  const revocationOf = useCertificateActionApproval(ApprovalPolicyType.CertRevocation, applicationId);
  const deletionOf = useCertificateActionApproval(ApprovalPolicyType.CertDeletion, applicationId);
  return (cert: TCertificate) => ({ revocation: revocationOf(cert), deletion: deletionOf(cert) });
};

export type CertificateActionApproval = ReturnType<
  ReturnType<typeof useCertificateActionApproval>
>;
export type CertificateApprovals = ReturnType<ReturnType<typeof useCertificateApprovals>>;

const pendingLabels: Record<TCertificateActionPolicyType, string> = {
  [ApprovalPolicyType.CertRevocation]: "Revocation pending",
  [ApprovalPolicyType.CertDeletion]: "Deletion pending"
};

export const approvalRequestHref = (
  orgId: string,
  { policyType, requestId }: CertificateActionApproval,
  applicationName?: string
) =>
  orgHref(
    orgId,
    `/cert-manager/approvals/${requestId}?policyType=${policyType}&${applicationName ? `applicationName=${encodeURIComponent(applicationName)}` : "from=root-requests"}`
  );

export const CertificateStatusBadge = ({
  cert,
  approvals,
  size
}: {
  cert: TCertificate;
  approvals?: CertificateApprovals;
  size?: "control-sm";
}) => {
  const { status, label } = getCertificateDisplayStatus(cert);
  const pendingActions = approvals
    ? [approvals.revocation, approvals.deletion].filter((approval) => approval.isPending)
    : [];
  if (!pendingActions.length)
    return (
      <Badge
        tone={statusTone[status]}
        dot={status !== CertStatus.RENEWED}
        size={size}
        collapse={Boolean(size)}
      >
        {label}
      </Badge>
    );
  const pendingBadges = pendingActions.map((approval) => {
    const detail = [
      status !== CertStatus.ACTIVE && `This certificate is ${label.toLowerCase()}.`,
      approval.replacesRequestReason
    ]
      .filter(Boolean)
      .join(" ");
    const badge = (
      <Badge key={approval.policyType} tone="warn" dot size={size} collapse={Boolean(size)}>
        {pendingLabels[approval.policyType]}
      </Badge>
    );
    return detail ? (
      <Tooltip key={approval.policyType} content={detail}>
        <span>{badge}</span>
      </Tooltip>
    ) : (
      badge
    );
  });
  return pendingBadges.length === 1 ? pendingBadges[0] : <>{pendingBadges}</>;
};

export const expiresSoon = (cert: TCertificate) =>
  getCertificateDisplayStatus(cert).status === CertStatus.ACTIVE && daysLeft(cert.notAfter) <= 30;

export const ExpiryBadge = ({ cert }: { cert: TCertificate }) =>
  expiresSoon(cert) ? (
    <Badge size="sm" tone="warn">{`In ${daysLeft(cert.notAfter)} days`}</Badge>
  ) : null;

const lifecycleBlock = (cert: TCertificate, isInventoryView: boolean) => {
  if (cert.deletedAt) return DELETED_CERTIFICATE_NO_ACTIONS;
  if (cert.renewedByCertificateId) return "A newer certificate already replaced this one";
  if (cert.status === CertStatus.REVOKED) return "Revoked certificates cannot renew";
  if (new Date(cert.notAfter) < new Date()) return "Expired certificates cannot renew";
  if (isInventoryView) return "Open it from its application to renew it";
  return undefined;
};

const renewBlock = (cert: TCertificate, isInventoryView: boolean) => {
  const lifecycle = lifecycleBlock(cert, isInventoryView);
  if (lifecycle) return lifecycle;
  if (cert.profileId) return undefined;
  return isManagedCertificate(cert)
    ? RENEWAL_UNAVAILABLE_NO_PROFILE
    : "Only managed certificates renew";
};

const autoRenewBlock = (cert: TCertificate, isInventoryView: boolean) => {
  const renew = renewBlock(cert, isInventoryView);
  if (renew) return renew;
  if (cert.hasPrivateKey === false) return "Auto renewal needs the private key";
  if (isExpiringWithinOneDay(cert.notAfter)) return "Expires within a day";
  return undefined;
};

const syncBlock = (cert: TCertificate, isInventoryView: boolean) => {
  if (cert.deletedAt) return DELETED_CERTIFICATE_NO_ACTIONS;
  if (isInventoryView) return "Open it from its application to manage syncs";
  if (cert.status !== CertStatus.ACTIVE || cert.renewedByCertificateId)
    return "Only active certificates sync";
  if (cert.source === CertSource.Discovered) return "Discovered certificates don't sync";
  return undefined;
};

const revokeBlock = (
  cert: TCertificate,
  isInventoryView: boolean,
  ca?: TUnifiedCertificateAuthority,
  revocation?: CertificateActionApproval
) => {
  if (cert.status === CertStatus.REVOKED) return "Already revoked";
  if (revocation?.blockedReason) return revocation.blockedReason;
  if (!cert.caId) return CA_CANNOT_REVOKE_REASON;
  const caBlockedReason = ca && getCaRevokeBlockedReason(ca);
  if (caBlockedReason) return caBlockedReason;
  if (cert.deletedAt && !canRevokeAfterDeletion(cert, ca?.type))
    return "This certificate can't be revoked after deletion";
  if (isInventoryView && cert.applicationId) return "Revoke it from its application";
  return undefined;
};

const deleteBlock = (
  cert: TCertificate,
  isInventoryView: boolean,
  deletion?: CertificateActionApproval
) => {
  if (cert.deletedAt) return DELETED_CERTIFICATE_NO_ACTIONS;
  if (isInventoryView && cert.applicationId) return "Delete it from its application";
  return deletion?.blockedReason;
};

export const certificateBlocks = (
  cert: TCertificate,
  {
    isInventoryView,
    ca,
    approvals
  }: {
    isInventoryView: boolean;
    ca?: TUnifiedCertificateAuthority;
    approvals?: CertificateApprovals;
  }
) => ({
  export: cert.deletedAt ? DELETED_CERTIFICATE_NO_ACTIONS : undefined,
  renew: renewBlock(cert, isInventoryView),
  autoRenew: autoRenewBlock(cert, isInventoryView),
  sync: syncBlock(cert, isInventoryView),
  revoke: revokeBlock(cert, isInventoryView, ca, approvals?.revocation),
  delete: deleteBlock(cert, isInventoryView, approvals?.deletion)
});

export const useCertManagerProjectId = (orgId: string, options?: { enabled?: boolean }) => {
  const { projects } = useV4Session();
  const { data, isPending } = useV4Adapter("certificates").useInstanceState(orgId, options);
  const projectId = data
    ? (getTabCertManagerProjectId() ??
      resolveCertManagerProjectId({
        orgId,
        activeProjectId: data.activeProjectId,
        memberProjectIds: projects.map((project) => project.id)
      }))
    : null;
  return { projectId, isPending };
};

export const useIsCertManagerAdmin = (projectId: string) => {
  const { data, isPending, error } = useV4Adapter("certificates").useProjectPermission({
    projectId
  });
  const isAdmin = data?.memberships.some((membership) =>
    membership.roles.some((role) => role.role === "admin")
  );
  return { isAdmin: Boolean(isAdmin), isPending: Boolean(projectId) && isPending, error };
};

export const useCertManagerAdminAccess = (orgId: string, enabled: boolean) => {
  const { projectId, isPending: isResolving } = useCertManagerProjectId(orgId, { enabled });
  const { isAdmin, isPending, error } = useIsCertManagerAdmin(enabled ? (projectId ?? "") : "");
  return {
    isPending: enabled && (isResolving || isPending),
    denied: Boolean(projectId) && !isPending && !error && !isAdmin
  };
};

export const useHasProjectCertificateSyncs = (orgId: string, enabled: boolean) => {
  const { projectId } = useCertManagerProjectId(orgId, { enabled });
  const { data } = useV4Adapter("pkiSyncs").useSyncs(projectId ?? "", {
    enabled: enabled && Boolean(projectId)
  });
  return Boolean(data?.some((sync) => !sync.applicationId));
};

export const useHasProjectApprovalPolicies = (orgId: string, enabled: boolean) => {
  const { projectId } = useCertManagerProjectId(orgId, { enabled });
  const { data } = useV4Adapter("approvalRequests").usePolicies(
    {
      policyType: ApprovalPolicyType.CertRequest,
      scope: ApprovalPolicyScope.Project,
      scopeId: projectId ?? ""
    },
    { enabled: enabled && Boolean(projectId) }
  );
  return Boolean(data?.some((policy) => !policy.scopeType));
};

export const usePendingRequestCount = (orgId: string, enabled: boolean) => {
  const { projectId } = useCertManagerProjectId(orgId, { enabled });
  const approvals = useV4Adapter("approvalRequests");
  const scope = {
    scope: ApprovalPolicyScope.Project,
    scopeId: enabled ? (projectId ?? "") : ""
  };
  const requests = [
    approvals.useRequests({ policyType: ApprovalPolicyType.CertRequest, ...scope }).data,
    approvals.useRequests({ policyType: ApprovalPolicyType.CertRevocation, ...scope }).data,
    approvals.useRequests({ policyType: ApprovalPolicyType.CertDeletion, ...scope }).data,
    approvals.useRequests({ policyType: ApprovalPolicyType.CertCodeSigning, ...scope }).data
  ];
  return requests
    .flatMap((list) => list ?? [])
    .filter((request) => request.status === ApprovalRequestStatus.Pending).length;
};

export const CertManagerNotSetUp = ({ orgId }: { orgId: string }) => (
  <EmptyState
    icon="cert"
    title="Certificate Management is not set up"
    actions={
      <Button variant="outline" asChild>
        <a href={orgHref(orgId, "/projects/cert-manager")}>Set up</a>
      </Button>
    }
  />
);

export const RevokeCertificateDialog = ({
  cert,
  isRevocationApprovalRequired = false,
  onClose
}: {
  cert?: TCertificate;
  isRevocationApprovalRequired?: boolean;
  onClose: () => void;
}) => {
  const [reason, setReason] = useState<string>(CrlReason.UNSPECIFIED);
  const revoke = useV4Adapter("certificates").useRevokeCertificate();
  return (
    <AlertDialog
      open={Boolean(cert)}
      onOpenChange={(next) => {
        if (next) return;
        onClose();
        setReason(CrlReason.UNSPECIFIED);
      }}
    >
      <AlertDialogContent tone="danger">
        <AlertDialogHeader>
          <AlertDialogTitle>{`Revoke ${cert ? certificateName(cert) : "certificate"}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {isRevocationApprovalRequired
              ? "Submitting creates an approval request. The certificate isn't revoked until it's approved."
              : "The next CRL lists it, and clients that check revocation reject it. You cannot undo this."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <Field label="Revocation reason">
          <Combobox
            label="Revocation reason"
            options={crlReasons}
            value={reason}
            onChange={setReason}
          />
        </Field>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction asChild>
            <Button
              variant="destructive"
              onClick={async () => {
                if (!cert) return;
                try {
                  const response = await revoke.mutateAsync({
                    id: cert.id,
                    revocationReason: reason
                  });
                  if (response.status === CertificateRevocationStatus.PendingApproval) {
                    toast({
                      tone: "ok",
                      title: "Revocation request submitted",
                      description: "The certificate stays active until the request is approved."
                    });
                    return;
                  }
                  if (response.crlWarning) {
                    toast({
                      tone: "neutral",
                      title: "Certificate revoked, CRL not regenerated",
                      description: response.crlWarning
                    });
                    return;
                  }
                  saved("Certificate revoked");
                } catch (error) {
                  failed("Failed to revoke certificate", error);
                }
              }}
            >
              {isRevocationApprovalRequired ? "Request revocation" : "Revoke certificate"}
            </Button>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

export const DeleteCertificateDialog = ({
  cert,
  ca,
  projectId,
  isDeletionApprovalRequired = false,
  onClose,
  onDeleted
}: {
  cert?: TCertificate;
  ca?: TUnifiedCertificateAuthority;
  projectId: string;
  isDeletionApprovalRequired?: boolean;
  onClose: () => void;
  onDeleted?: () => void;
}) => {
  const remove = useV4Adapter("certificates").useDeleteCertificate();
  const { holdingSyncs, isLoadingHoldingSyncs } = useCertificateHoldingSyncs({
    projectId,
    certificateId: cert?.id,
    applicationId: cert?.applicationId,
    isEnabled: Boolean(cert)
  });
  const canRevoke = Boolean(cert?.caId && !(ca && getCaRevokeBlockedReason(ca)));
  return (
    <AlertDialog open={Boolean(cert)} onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent tone="danger" confirmText="delete">
        <AlertDialogHeader>
          <AlertDialogTitle>{`Delete ${cert ? certificateName(cert) : "certificate"}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {getCertificateDeletionWarning(
              cert,
              canRevoke,
              cert ? canRevokeAfterDeletion(cert, ca?.type) : true,
              isDeletionApprovalRequired
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <CertificateSyncImpact holdingSyncs={holdingSyncs} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={isLoadingHoldingSyncs}
            onClick={async () => {
              if (!cert) return;
              try {
                const response = await remove.mutateAsync({ id: cert.id });
                if (response.status === CertificateDeletionStatus.PendingApproval) {
                  toast({
                    tone: "ok",
                    title: "Deletion request submitted",
                    description: "The certificate stays until the request is approved."
                  });
                  onClose();
                  return;
                }
              } catch (error) {
                failed("Failed to delete certificate", error);
                return;
              }
              onDeleted?.();
            }}
          >
            {isDeletionApprovalRequired ? "Request deletion" : "Delete"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const reasonFor = (allowed: boolean, blocked?: string) =>
  allowed ? undefined : (blocked ?? RESTRICTED);

export const useCertificatePermissions = (
  cert: TCertificate,
  projectId: string,
  approvals?: CertificateApprovals
) => {
  const { data: appAccess } = useV4Adapter("pkiApplications").useApplicationPermissions(
    cert.applicationId ?? ""
  );
  const { permission } = useProjectPermission(projectId);
  const access = cert.applicationId
    ? getApplicationCertificateAccess({
        applicationName: cert.applicationName ?? "this application",
        permission: appAccess?.permission,
        isRevocationApprovalRequired: approvals?.revocation.isApprovalRequired,
        isDeletionApprovalRequired: approvals?.deletion.isApprovalRequired
      })
    : undefined;
  const certSubject = subject(ProjectPermissionSub.Certificates, {
    commonName: cert.commonName,
    altNames: cert.altNames?.split(",").map((name) => name.trim()),
    serialNumber: cert.serialNumber,
    friendlyName: cert.friendlyName,
    metadata: cert.metadata
  });
  const canEdit =
    access?.canEdit ?? permission.can(ProjectPermissionCertificateActions.Edit, certSubject);
  const hasDeletePermission =
    access?.hasDeletePermission ??
    permission.can(ProjectPermissionCertificateActions.Delete, certSubject);
  return {
    access,
    canEdit,
    hasDeletePermission,
    canDelete: access?.canDelete ?? hasDeletePermission,
    canRevoke: access?.canRevoke ?? hasDeletePermission,
    canManageSyncs:
      access?.canManagePkiSyncs ??
      permission.can(ProjectPermissionPkiSyncActions.Edit, ProjectPermissionSub.PkiSyncs)
  };
};

export const useCertificateReasons = (
  cert: TCertificate,
  projectId: string,
  blocks: ReturnType<typeof certificateBlocks>,
  approvals: CertificateApprovals
) => {
  const { access, canEdit, hasDeletePermission, canDelete, canRevoke, canManageSyncs } =
    useCertificatePermissions(cert, projectId, approvals);
  const editReason = reasonFor(canEdit, access?.editBlockedReason);
  return {
    hasDeletePermission,
    editReason,
    renewReason: blocks.renew ?? reasonFor(access?.canRenew ?? canEdit, access?.renewBlockedReason),
    autoRenewReason: blocks.autoRenew ?? editReason,
    syncReason: blocks.sync ?? reasonFor(canManageSyncs, access?.managePkiSyncsBlockedReason),
    revokeReason: blocks.revoke ?? reasonFor(canRevoke, access?.revokeBlockedReason),
    deleteReason: blocks.delete ?? reasonFor(canDelete, access?.deleteBlockedReason),
    metadataReason: cert.deletedAt
      ? DELETED_CERTIFICATE_NO_ACTIONS
      : reasonFor(canEdit, access?.editMetadataBlockedReason)
  };
};
