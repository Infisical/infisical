import { useState } from "react";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { BanIcon, ChevronLeftIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import {
  EditPkiSyncModal,
  PkiSyncImportStatusBadge,
  PkiSyncRemoveStatusBadge,
  TPkiSyncEditStepKey
} from "@app/components/pki-syncs";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
  DetailGroup,
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  PageLoader,
  ProviderIcon
} from "@app/components/v3";
import { ROUTE_PATHS } from "@app/const/routes";
import { useProject } from "@app/context";
import { PKI_SYNC_MAP } from "@app/helpers/pkiSyncs";
import { getInstancePinningLink } from "@app/helpers/project";
import { usePopUp } from "@app/hooks";
import { useGetPkiSync } from "@app/hooks/api/pkiSyncs";
import { ApplicationTab } from "@app/pages/cert-manager/ApplicationDetailsByIDPage/application-tabs";
import { IntegrationsListPageTabs } from "@app/types/integrations";

import {
  PkiSyncActionTriggers,
  PkiSyncAuditLogsSection,
  PkiSyncCertificatesSection,
  PkiSyncCommandsSection,
  PkiSyncDestinationSection,
  PkiSyncDetailsSection,
  PkiSyncFieldMappingsSection,
  PkiSyncIisBindingsSection,
  PkiSyncOptionsSection
} from "./components";

const PageContent = () => {
  const navigate = useNavigate();
  const { currentProject } = useProject();
  const projectId = currentProject.id;
  const { syncId, orgId } = useParams({
    from: ROUTE_PATHS.CertManager.PkiSyncDetailsByIDPage.id
  });
  const { applicationName } = useSearch({
    from: ROUTE_PATHS.CertManager.PkiSyncDetailsByIDPage.id
  });

  const { handlePopUpToggle, popUp, handlePopUpOpen } = usePopUp(["editSync"] as const);
  const [editStepKey, setEditStepKey] = useState<TPkiSyncEditStepKey | undefined>(undefined);

  const { data: pkiSync, isPending } = useGetPkiSync(
    { syncId, projectId },
    {
      refetchInterval: 30000
    }
  );

  if (isPending) {
    return <PageLoader />;
  }

  if (!pkiSync) {
    return (
      <div className="flex h-full w-full items-center justify-center px-20">
        <Empty className="max-w-2xl">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BanIcon />
            </EmptyMedia>
            <EmptyTitle>Could not find PKI Sync with ID {syncId}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const destinationDetails = PKI_SYNC_MAP[pkiSync.destination];

  const backLinkClassName =
    "mb-4 flex w-fit cursor-pointer items-center gap-x-1 text-sm text-muted transition duration-100 hover:text-muted/80";

  const handleBack = () => {
    if (applicationName) {
      navigate({
        to: "/organizations/$orgId/cert-manager/applications/$applicationName",
        params: { orgId, applicationName },
        search: { selectedTab: ApplicationTab.Syncs }
      });
      return;
    }
    navigate({
      to: ROUTE_PATHS.CertManager.IntegrationsListPage.path,
      params: { orgId },
      search: { selectedTab: IntegrationsListPageTabs.PkiSyncs }
    });
  };

  const handleEdit = () => {
    setEditStepKey(undefined);
    handlePopUpOpen("editSync");
  };
  const handleEditCertificates = () => {
    setEditStepKey("certificates");
    handlePopUpOpen("editSync");
  };

  return (
    <>
      <div className="container mx-auto flex flex-col justify-between bg-page font-sans text-foreground-inverse">
        <div className="mx-auto mb-6 w-full max-w-8xl">
          {applicationName ? (
            <Link
              {...getInstancePinningLink(orgId, currentProject, `applications/${applicationName}`)!}
              search={{ selectedTab: ApplicationTab.Syncs } as never}
              className={backLinkClassName}
            >
              <ChevronLeftIcon className="size-4" />
              Back to Application
            </Link>
          ) : (
            <Link
              {...getInstancePinningLink(orgId, currentProject, "integrations")!}
              search={{ selectedTab: IntegrationsListPageTabs.PkiSyncs } as never}
              className={backLinkClassName}
            >
              <ChevronLeftIcon className="size-4" />
              Certificate Syncs
            </Link>
          )}
          <div className="mb-6 flex w-full items-center gap-3">
            <ProviderIcon
              alt={`${destinationDetails.name} sync`}
              icon={destinationDetails.image}
              className="mt-1.5 ml-1 w-12"
            />
            <div className="min-w-0">
              <p className="truncate text-2xl font-medium text-foreground-inverse">
                {pkiSync.name}
              </p>
              <p className="mt-1 leading-3 text-accent">
                {pkiSync.description || `${destinationDetails.name} PKI Sync`}
              </p>
            </div>
            <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2">
              <PkiSyncImportStatusBadge pkiSync={pkiSync} />
              <PkiSyncRemoveStatusBadge pkiSync={pkiSync} />
            </div>
          </div>
          <div className="flex justify-center">
            <div className="mr-4 w-80">
              <Card>
                <CardHeader className="grid-cols-[1fr_auto] border-b">
                  <CardTitle>Details</CardTitle>
                  <CardAction className="col-start-2 row-start-1 self-start justify-self-end">
                    <PkiSyncActionTriggers
                      pkiSync={pkiSync}
                      onEdit={handleEdit}
                      onDelete={handleBack}
                    />
                  </CardAction>
                </CardHeader>
                <CardContent>
                  <DetailGroup>
                    <PkiSyncDetailsSection pkiSync={pkiSync} />
                    <PkiSyncDestinationSection pkiSync={pkiSync} />
                    <PkiSyncFieldMappingsSection pkiSync={pkiSync} />
                  </DetailGroup>
                  <PkiSyncCommandsSection pkiSync={pkiSync} />
                  <PkiSyncOptionsSection pkiSync={pkiSync} />
                </CardContent>
              </Card>
            </div>
            <div className="flex flex-1 flex-col gap-4">
              <PkiSyncIisBindingsSection pkiSync={pkiSync} />
              <PkiSyncCertificatesSection
                pkiSync={pkiSync}
                onEditCertificates={handleEditCertificates}
              />
              <PkiSyncAuditLogsSection pkiSync={pkiSync} />
            </div>
          </div>
        </div>
      </div>
      <EditPkiSyncModal
        isOpen={popUp.editSync.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("editSync", isOpen)}
        pkiSync={pkiSync}
        initialStepKey={editStepKey}
      />
    </>
  );
};

export const PkiSyncDetailsByIDPage = () => {
  return (
    <>
      <PageTitle title="PKI Sync" />
      <link rel="icon" href="/infisical.ico" />
      <PageContent />
    </>
  );
};
