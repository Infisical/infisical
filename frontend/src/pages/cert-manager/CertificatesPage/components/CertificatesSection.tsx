import { ImportIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { ProjectPermissionCan } from "@app/components/permissions";
import {
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DocumentationLinkBadge
} from "@app/components/v3";
import { ConfirmationAlertDialog } from "@app/components/v3/platform";
import {
  ProjectPermissionCertificateActions,
  ProjectPermissionSub,
  useProject
} from "@app/context";
import {
  getCertificateDeletionTitle,
  getCertificateDeletionToast,
  getCertificateDeletionWarning
} from "@app/helpers/certificateTable";
import { useDeleteCert, useDownloadCertPkcs12 } from "@app/hooks/api";
import {
  PkiApplicationResourceActions,
  PkiApplicationResourceSub,
  useGetPkiApplicationPermissions
} from "@app/hooks/api/pkiApplications";
import { usePopUp } from "@app/hooks/usePopUp";

import { PkiDocsUrls } from "../../pki-docs-urls";
import { CertificateCertModal } from "./CertificateCertModal";
import { CertificateDeletionSyncImpact } from "./CertificateDeletionSyncImpact";
import { CertificateExportModal, ExportOptions } from "./CertificateExportModal";
import { CertificateImportSheet } from "./CertificateImportSheet";
import { CertificateManagePkiSyncsModal } from "./CertificateManagePkiSyncsModal";
import { CertificateManageRenewalModal } from "./CertificateManageRenewalModal";
import { CertificateRenewalModal } from "./CertificateRenewalModal";
import { CertificateRevocationModal } from "./CertificateRevocationModal";
import { CertificatesTable } from "./CertificatesTable";
import type { FilterRule } from "./inventory-types";
import { useCertificateHoldingSyncs } from "./useCertificateHoldingSyncs";

type CertificatesSectionProps = {
  externalFilter?: {
    search?: string;
  };
  dashboardFilters?: FilterRule[];
  dashboardViewId?: string;
  applicationId?: string;
  applicationName?: string;
};

export const CertificatesSection = ({
  externalFilter,
  dashboardFilters,
  dashboardViewId,
  applicationId,
  applicationName
}: CertificatesSectionProps) => {
  const { currentProject } = useProject();
  const { mutateAsync: deleteCert } = useDeleteCert();
  const { mutateAsync: downloadCertPkcs12 } = useDownloadCertPkcs12();
  const { data: appPermissionData } = useGetPkiApplicationPermissions(applicationId ?? "");
  const canImportIntoApplication = Boolean(
    appPermissionData?.permission?.can(
      PkiApplicationResourceActions.Import,
      PkiApplicationResourceSub.Certificates
    )
  );

  const { popUp, handlePopUpOpen, handlePopUpClose, handlePopUpToggle } = usePopUp([
    "issueCertificate",
    "certificateImport",
    "certificateCert",
    "certificateExport",
    "deleteCertificate",
    "revokeCertificate",
    "manageRenewal",
    "renewCertificate",
    "managePkiSyncs"
  ] as const);

  const onRemoveCertificateSubmit = async (id: string) => {
    if (!currentProject?.slug) return;

    const response = await deleteCert({
      id
    });

    createNotification({
      text: getCertificateDeletionToast(response),
      type: "success"
    });

    handlePopUpClose("deleteCertificate");
  };

  const handleCertificateExport = async (
    format: "pem" | "pkcs12",
    {
      certificateId,
      serialNumber
    }: {
      certificateId: string;
      serialNumber: string;
    },
    options?: ExportOptions
  ) => {
    if (format === "pem") {
      handlePopUpOpen("certificateCert", { serialNumber });
    } else if (format === "pkcs12") {
      if (!currentProject?.slug) return;

      if (!options?.pkcs12?.password || !options?.pkcs12?.alias) {
        createNotification({
          text: "Password and alias are required for PKCS12 export",
          type: "error"
        });
        return;
      }

      try {
        await downloadCertPkcs12({
          certificateId,
          password: options.pkcs12.password,
          alias: options.pkcs12.alias
        });

        createNotification({
          text: "PKCS12 certificate downloaded successfully",
          type: "success"
        });
      } catch (error) {
        createNotification({
          text: error instanceof Error ? error.message : "Failed to download PKCS12 certificate",
          type: "error"
        });
      }
    }
  };

  const deleteCertificateData = popUp?.deleteCertificate?.data as
    | {
        commonName: string;
        altNames?: string | null;
        friendlyName?: string | null;
        serialNumber: string;
        status: string;
        notAfter: string;
        hasPrivateKey?: boolean;
        canRevoke?: boolean;
        isRevocableAfterDeletion?: boolean;
        isDeletionApprovalRequired?: boolean;
        certificateId?: string;
        applicationId?: string | null;
      }
    | undefined;

  const { holdingSyncs, isLoadingHoldingSyncs } = useCertificateHoldingSyncs({
    certificateId: deleteCertificateData?.certificateId,
    applicationId: deleteCertificateData?.applicationId ?? applicationId,
    isEnabled: popUp.deleteCertificate.isOpen
  });

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle className="flex items-center gap-x-2">
          Certificates
          {applicationId && <DocumentationLinkBadge href={PkiDocsUrls.applications.certificates} />}
        </CardTitle>
        <CardDescription>
          {applicationId
            ? "Filter, view, and manage certificates across this application."
            : "View, filter, and manage all certificates."}
        </CardDescription>
        {applicationId && canImportIntoApplication && (
          <CardAction>
            <Button variant="outline" onClick={() => handlePopUpOpen("certificateImport")}>
              <ImportIcon />
              Import
            </Button>
          </CardAction>
        )}
        {!applicationId && (
          <CardAction>
            <ProjectPermissionCan
              I={ProjectPermissionCertificateActions.Import}
              a={ProjectPermissionSub.Certificates}
            >
              {(isAllowed) => (
                <Button
                  variant="outline"
                  onClick={() => handlePopUpOpen("certificateImport")}
                  disabled={!isAllowed}
                >
                  <ImportIcon />
                  Import
                </Button>
              )}
            </ProjectPermissionCan>
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        <CertificatesTable
          handlePopUpOpen={handlePopUpOpen}
          externalFilter={externalFilter}
          dashboardFilters={dashboardFilters}
          dashboardViewId={dashboardViewId}
          applicationId={applicationId}
          applicationName={applicationName}
        />
        <CertificateImportSheet
          popUp={popUp}
          handlePopUpToggle={handlePopUpToggle}
          applicationId={applicationId}
        />
        <CertificateCertModal
          popUp={popUp}
          handlePopUpToggle={handlePopUpToggle}
          applicationId={applicationId}
        />
        <CertificateExportModal
          popUp={popUp}
          handlePopUpToggle={handlePopUpToggle}
          onFormatSelected={handleCertificateExport}
        />
        <CertificateManageRenewalModal popUp={popUp} handlePopUpToggle={handlePopUpToggle} />
        <CertificateRenewalModal
          popUp={popUp}
          applicationName={applicationName}
          handlePopUpToggle={handlePopUpToggle}
        />
        <CertificateRevocationModal popUp={popUp} handlePopUpToggle={handlePopUpToggle} />
        <CertificateManagePkiSyncsModal
          popUp={popUp.managePkiSyncs}
          handlePopUpToggle={handlePopUpToggle}
          applicationName={applicationName}
        />
        <ConfirmationAlertDialog
          isOpen={popUp.deleteCertificate.isOpen}
          title={
            deleteCertificateData
              ? getCertificateDeletionTitle(deleteCertificateData)
              : "Delete Certificate?"
          }
          description={
            <>
              {getCertificateDeletionWarning(
                deleteCertificateData,
                deleteCertificateData?.canRevoke,
                deleteCertificateData?.isRevocableAfterDeletion,
                deleteCertificateData?.isDeletionApprovalRequired
              )}
              <CertificateDeletionSyncImpact holdingSyncs={holdingSyncs} />
            </>
          }
          onOpenChange={(isOpen) => handlePopUpToggle("deleteCertificate", isOpen)}
          isPending={isLoadingHoldingSyncs}
          confirmKey="confirm"
          confirmLabel={
            deleteCertificateData?.isDeletionApprovalRequired ? "Request Deletion" : undefined
          }
          onConfirm={() =>
            onRemoveCertificateSubmit(
              (popUp?.deleteCertificate?.data as { certificateId: string })?.certificateId
            )
          }
        />
      </CardContent>
    </Card>
  );
};
