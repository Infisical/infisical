import { useState } from "react";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { AxiosError } from "axios";
import {
  CheckIcon,
  ChevronLeftIcon,
  CopyIcon,
  MoreHorizontalIcon,
  PencilIcon,
  Trash2Icon
} from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import {
  AccessRestrictedDialog,
  Button,
  ConfirmationAlertDialog,
  DocumentationLinkBadge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  PageHeader,
  PageLoader,
  ResourceIcon,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { useProject } from "@app/context";
import { usePopUp, useToggle } from "@app/hooks";
import {
  PkiApplicationResourceActions,
  PkiApplicationResourceSub,
  useDeletePkiApplication,
  useGetPkiApplicationByName,
  useGetPkiApplicationPermissions,
  useListPkiApplicationMembers,
  useListPkiApplicationProfiles
} from "@app/hooks/api/pkiApplications";
import { ProjectType } from "@app/hooks/api/projects/types";

import { PkiApplicationModal } from "../ApplicationsPage/components/PkiApplicationModal";
import { PkiDocsUrls } from "../pki-docs-urls";
import { ApplicationTab } from "./application-tabs";
import { ApplicationCertificatesTab } from "./components/ApplicationCertificatesTab";
import { ApplicationMembersTab } from "./components/ApplicationMembersTab";
import { ApplicationRequestsTab } from "./components/ApplicationRequestsTab";
import { ApplicationSettingsTab } from "./components/ApplicationSettingsTab";
import { ApplicationSyncsTab } from "./components/ApplicationSyncsTab";

type PermissionedTabProps = {
  value: string;
  label: string;
  isBlocked: boolean;
  blockedReason: string;
};

const PermissionedTab = ({ value, label, isBlocked, blockedReason }: PermissionedTabProps) => {
  if (!isBlocked) {
    return <TabsTrigger value={value}>{label}</TabsTrigger>;
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex">
          <TabsTrigger value={value} disabled>
            {label}
          </TabsTrigger>
        </span>
      </TooltipTrigger>
      <TooltipContent>{blockedReason}</TooltipContent>
    </Tooltip>
  );
};

export const ApplicationDetailsByIDPage = () => {
  const params = useParams({ strict: false }) as {
    applicationName?: string;
    orgId?: string;
  };
  const { applicationName, orgId } = params;
  const { currentProject } = useProject();
  const projectId = currentProject.id;
  const search = useSearch({ strict: false }) as { selectedTab?: string; search?: string };
  const navigate = useNavigate();

  const {
    data: application,
    isPending,
    isError: isAppError,
    error: appError
  } = useGetPkiApplicationByName(applicationName ?? "");
  const { data: profiles = [] } = useListPkiApplicationProfiles(application?.id ?? "");
  const { data: members = [] } = useListPkiApplicationMembers(application?.id ?? "");
  const {
    data: permissionData,
    isPending: isPermissionsPending,
    isError: isPermissionsError,
    error: permissionsError
  } = useGetPkiApplicationPermissions(application?.id ?? "");
  const deleteApp = useDeletePkiApplication();
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [isIdCopied, setIsIdCopied] = useToggle(false);
  const {
    popUp: editPopUp,
    handlePopUpOpen: handleEditPopUpOpen,
    handlePopUpToggle: handleEditPopUpToggle
  } = usePopUp(["application"] as const);

  const ability = permissionData?.permission;
  const canViewCertificates = ability?.can(
    PkiApplicationResourceActions.Read,
    PkiApplicationResourceSub.Certificates
  );
  const canViewSyncs = ability?.can(
    PkiApplicationResourceActions.Read,
    PkiApplicationResourceSub.PkiSyncs
  );
  const canViewRequests = canViewCertificates;
  const canEditApplication = Boolean(
    ability?.can(PkiApplicationResourceActions.Edit, PkiApplicationResourceSub.Application)
  );
  const canDeleteApplication = Boolean(
    ability?.can(PkiApplicationResourceActions.Delete, PkiApplicationResourceSub.Application)
  );
  const isNonMemberAdmin = Boolean(permissionData && permissionData.memberships.length === 0);

  const requestedTab = search.selectedTab ?? "";
  const defaultTab = isNonMemberAdmin ? "members" : "certificates";
  const selectedTab =
    isNonMemberAdmin && requestedTab !== "members" && requestedTab !== "settings"
      ? defaultTab
      : requestedTab || defaultTab;

  const handleCopyId = () => {
    if (!application) return;
    navigator.clipboard.writeText(application.id);
    setIsIdCopied.on();
    createNotification({ type: "info", text: "Application ID copied to clipboard" });
    setTimeout(() => setIsIdCopied.off(), 2000);
  };

  const handleDelete = async () => {
    if (!application) return;
    try {
      await deleteApp.mutateAsync({ applicationId: application.id });
      createNotification({ type: "success", text: `Deleted ${application.name}` });
      setIsDeleteOpen(false);
      navigate({
        to: "/organizations/$orgId/cert-manager/applications",
        params: { orgId: orgId ?? "" }
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : "Failed to delete application.";
      createNotification({ type: "error", text: detail });
    }
  };

  if (isPending) {
    return (
      <>
        <PageTitle title="Application" />
        <PageLoader />
      </>
    );
  }

  const isAccessForbidden =
    (isAppError && appError instanceof AxiosError && appError.response?.status === 403) ||
    (isPermissionsError &&
      permissionsError instanceof AxiosError &&
      permissionsError.response?.status === 403);

  if (isAccessForbidden) {
    return (
      <>
        <PageTitle title="Application" />
        <AccessRestrictedDialog
          missing={[
            { action: "Access", subject: applicationName ?? "Application", labelled: true }
          ]}
        />
      </>
    );
  }

  if (!application) {
    return (
      <>
        <PageTitle title="Application" />
        <div className="p-12 text-muted">Application not found.</div>
      </>
    );
  }

  if (isPermissionsPending) {
    return (
      <>
        <PageTitle title="Application" />
        <PageLoader />
      </>
    );
  }

  return (
    <>
      <PageTitle title={application.name || "Application"} />
      <div className="h-full bg-page">
        <div className="mx-auto flex flex-col text-foreground-inverse">
          <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
            <PageHeader
              backLink={
                <Link
                  to="/organizations/$orgId/cert-manager/applications"
                  params={{ orgId: orgId ?? "" }}
                >
                  <ChevronLeftIcon size={16} />
                  Back to Applications
                </Link>
              }
              scope={ProjectType.CertificateManager}
              icon={ResourceIcon}
              title={
                <span className="inline-flex items-center gap-x-2 align-middle">
                  {application.name}
                  <DocumentationLinkBadge href={PkiDocsUrls.applications.overview} />
                </span>
              }
              description={
                application.description ? (
                  <span className="break-all">{application.description}</span>
                ) : undefined
              }
            >
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline">
                    <MoreHorizontalIcon />
                    Options
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" sideOffset={2}>
                  <DropdownMenuItem onClick={handleCopyId}>
                    {isIdCopied ? <CheckIcon /> : <CopyIcon />}
                    Copy ID
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    isDisabled={!canEditApplication}
                    onClick={() => handleEditPopUpOpen("application", application)}
                  >
                    <PencilIcon />
                    Edit Application
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    variant="danger"
                    isDisabled={!canDeleteApplication}
                    onClick={() => setIsDeleteOpen(true)}
                  >
                    <Trash2Icon />
                    Delete Application
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </PageHeader>

            <Tabs
              value={selectedTab}
              onValueChange={(v) =>
                navigate({
                  to: "/organizations/$orgId/cert-manager/applications/$applicationName",
                  params: {
                    orgId: orgId ?? "",
                    applicationName: application.name
                  },
                  search: {
                    selectedTab: v as ApplicationTab
                  }
                })
              }
            >
              <TabsList variant="project" aria-label="Application sections">
                {(canViewCertificates || isNonMemberAdmin) && (
                  <PermissionedTab
                    value="certificates"
                    label="Certificate Inventory"
                    isBlocked={isNonMemberAdmin}
                    blockedReason="You do not have permission to view certificates"
                  />
                )}
                {(canViewRequests || isNonMemberAdmin) && (
                  <PermissionedTab
                    value="requests"
                    label="Certificate Requests"
                    isBlocked={isNonMemberAdmin}
                    blockedReason="You do not have permission to view certificate requests"
                  />
                )}
                {(canViewSyncs || isNonMemberAdmin) && (
                  <PermissionedTab
                    value="syncs"
                    label="Certificate Syncs"
                    isBlocked={isNonMemberAdmin}
                    blockedReason="You do not have permission to view certificate syncs"
                  />
                )}
                <TabsTrigger value="members">Members</TabsTrigger>
                <TabsTrigger value="settings">Settings</TabsTrigger>
              </TabsList>
              {canViewCertificates && (
                <TabsContent className="pt-2" value="certificates">
                  <ApplicationCertificatesTab
                    applicationId={application.id}
                    applicationName={application.name}
                    initialSearch={search.search}
                  />
                </TabsContent>
              )}
              {canViewRequests && (
                <TabsContent className="pt-2" value="requests">
                  <ApplicationRequestsTab
                    applicationId={application.id}
                    applicationName={application.name}
                  />
                </TabsContent>
              )}
              {canViewSyncs && (
                <TabsContent className="pt-2" value="syncs">
                  <ApplicationSyncsTab
                    applicationId={application.id}
                    applicationName={application.name}
                    projectId={projectId}
                  />
                </TabsContent>
              )}
              <TabsContent className="pt-2" value="members">
                <ApplicationMembersTab members={members} applicationId={application.id} />
              </TabsContent>
              <TabsContent className="pt-2" value="settings">
                <ApplicationSettingsTab application={application} profiles={profiles} />
              </TabsContent>
            </Tabs>
          </div>
        </div>
      </div>

      <ConfirmationAlertDialog
        isOpen={isDeleteOpen}
        onOpenChange={setIsDeleteOpen}
        title={`Delete ${application.name}?`}
        description="This unattaches all Profiles, app-scoped syncs/alerts, and revokes app-only memberships. Issued certificates remain in Certificate Manager but lose their application tag. Certificate Manager alerts that target only this application are deleted."
        confirmKey={application.name}
        confirmLabel="Delete Application"
        onConfirm={handleDelete}
      />

      <PkiApplicationModal popUp={editPopUp} handlePopUpToggle={handleEditPopUpToggle} />
    </>
  );
};
