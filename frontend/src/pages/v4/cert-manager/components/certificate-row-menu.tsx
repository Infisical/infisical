import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { Icon } from "@infisical/cipher/ui/icon";

import {
  ProjectPermissionCertificateActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import type { CaType } from "@app/hooks/api/ca/enums";
import type { TCertificate } from "@app/hooks/api/certificates/types";
import { getApplicationCertificateAccess } from "@app/pages/cert-manager/CertificatesPage/components/CertificatesTable.utils";

import { useProjectPermission } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { RESTRICTED } from "../../access/ui";
import { useV4Adapter } from "../../data/adapters";
import { CertificateSyncsDialog } from "../CertificateDetailsByIDPage/certificate-syncs";
import { AssignApplicationDialog } from "../InventoryPage/assign-application-dialog";
import {
  certificateBlocks,
  certificateName,
  DeleteCertificateDialog,
  RevokeCertificateDialog,
  useCertificateReasons,
  useRevocationApprovals
} from "./certificate";
import { ExportCertificateDialog } from "./certificate-export";
import { AutoRenewalDialog } from "./certificate-requests/auto-renewal-dialog";
import { RenewCertificateSheet } from "./certificate-requests/renew-sheet";

type CertificateRowActionKind =
  | "export"
  | "renew"
  | "autoRenew"
  | "sync"
  | "assign"
  | "revoke"
  | "delete";
export type CertificateRowAction = { kind: CertificateRowActionKind; cert: TCertificate };

const useIsProjectAdmin = (projectId: string) => {
  const { data: access } = useV4Adapter("certificates").useProjectPermission({ projectId });
  return Boolean(
    access?.memberships.some((membership) => membership.roles.some((role) => role.role === "admin"))
  );
};

export const CertificateRowMenu = ({
  cert,
  caType,
  projectId,
  onView,
  onAction
}: {
  cert: TCertificate;
  caType?: CaType;
  projectId: string;
  onView: () => void;
  onAction: (kind: CertificateRowActionKind) => void;
}) => {
  const isAdmin = useIsProjectAdmin(projectId);
  const revocation = useRevocationApprovals(cert.applicationId)(cert);
  const blocks = certificateBlocks(cert, {
    isInventoryView: !cert.applicationName,
    caType,
    revocation
  });
  const { editReason, renewReason, autoRenewReason, syncReason, revokeReason, deleteReason } =
    useCertificateReasons(cert, projectId, blocks, revocation);
  const updateRenewal = useV4Adapter("certificates").useUpdateRenewalConfig();
  const isAutoRenewalEnabled = Boolean(cert.renewBeforeDays && cert.renewBeforeDays > 0);
  const disableAutoRenewal = async () => {
    try {
      await updateRenewal.mutateAsync({ certificateId: cert.id, enableAutoRenewal: false });
      saved(`Auto renewal disabled for ${certificateName(cert)}`);
    } catch (error) {
      failed("Failed to disable auto renewal", error);
    }
  };
  return (
    <>
      <DropdownMenuItem onSelect={onView}>
        <Icon name="eye" />
        View details
      </DropdownMenuItem>
      <DropdownMenuItem disabledReason={blocks.export} onSelect={() => onAction("export")}>
        <Icon name="download" />
        Export certificate
      </DropdownMenuItem>
      <DropdownMenuItem disabledReason={renewReason} onSelect={() => onAction("renew")}>
        <Icon name="sync" />
        Renew now
      </DropdownMenuItem>
      <DropdownMenuItem disabledReason={autoRenewReason} onSelect={() => onAction("autoRenew")}>
        <Icon name="clock" />
        {isAutoRenewalEnabled ? "Manage auto renewal" : "Enable auto renewal"}
      </DropdownMenuItem>
      {isAutoRenewalEnabled && !blocks.autoRenew && (
        <DropdownMenuItem disabledReason={editReason} onSelect={disableAutoRenewal}>
          <Icon name="x" />
          Disable auto renewal
        </DropdownMenuItem>
      )}
      <DropdownMenuItem disabledReason={syncReason} onSelect={() => onAction("sync")}>
        <Icon name="link" />
        Manage certificate syncs
      </DropdownMenuItem>
      {!cert.applicationId && !cert.deletedAt && (
        <DropdownMenuItem
          disabledReason={isAdmin ? undefined : RESTRICTED}
          onSelect={() => onAction("assign")}
        >
          <Icon name="app-window" />
          Assign to application
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        variant="destructive"
        disabledReason={revokeReason}
        onSelect={() => onAction("revoke")}
      >
        <Icon name="x" />
        {revocation.isRevocationApprovalRequired ? "Request revocation" : "Revoke certificate"}
      </DropdownMenuItem>
      <DropdownMenuItem
        variant="destructive"
        disabledReason={deleteReason}
        onSelect={() => onAction("delete")}
      >
        <Icon name="trash" />
        Delete certificate
      </DropdownMenuItem>
    </>
  );
};

const CertificateRenewSheet = ({
  cert,
  projectId,
  applicationName,
  onClose
}: {
  cert: TCertificate;
  projectId: string;
  applicationName?: string;
  onClose: () => void;
}) => {
  const { permission } = useProjectPermission(projectId);
  const { data: appAccess } = useV4Adapter("pkiApplications").useApplicationPermissions(
    cert.applicationId ?? ""
  );
  const canRevoke = cert.applicationId
    ? getApplicationCertificateAccess({
        applicationName: cert.applicationName ?? "this application",
        permission: appAccess?.permission
      }).canDelete
    : permission.can(ProjectPermissionCertificateActions.Delete, ProjectPermissionSub.Certificates);
  return (
    <RenewCertificateSheet
      cert={cert}
      applicationName={applicationName}
      canRevoke={canRevoke}
      onClose={onClose}
    />
  );
};

export const CertificateRowDialogs = ({
  action: { kind, cert },
  caType,
  projectId,
  applicationName,
  onClose
}: {
  action: CertificateRowAction;
  caType?: CaType;
  projectId: string;
  applicationName?: string;
  onClose: () => void;
}) => {
  const { isRevocationApprovalRequired } = useRevocationApprovals(cert.applicationId)(cert);
  switch (kind) {
    case "export":
      return <ExportCertificateDialog cert={cert} projectId={projectId} onClose={onClose} />;
    case "renew":
      return (
        <CertificateRenewSheet
          cert={cert}
          projectId={projectId}
          applicationName={applicationName}
          onClose={onClose}
        />
      );
    case "autoRenew":
      return <AutoRenewalDialog cert={cert} onClose={onClose} />;
    case "sync":
      return (
        <CertificateSyncsDialog
          open
          onOpenChange={(next) => !next && onClose()}
          certificate={cert}
          projectId={projectId}
        />
      );
    case "assign":
      return <AssignApplicationDialog cert={cert} onClose={onClose} />;
    case "revoke":
      return (
        <RevokeCertificateDialog
          cert={cert}
          isRevocationApprovalRequired={isRevocationApprovalRequired}
          onClose={onClose}
        />
      );
    default:
      return (
        <DeleteCertificateDialog
          cert={cert}
          caType={caType}
          projectId={projectId}
          onClose={onClose}
        />
      );
  }
};
