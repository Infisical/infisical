import { useState } from "react";
import { useTranslation } from "react-i18next";
import { subject } from "@casl/ability";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  ChevronLeftIcon,
  CircleAlertIcon,
  EllipsisIcon,
  InfoIcon,
  RefreshCwIcon,
  ShieldIcon
} from "lucide-react";

import { AssumePrivilegesDialog } from "@app/components/assume-privileges";
import { CustomRolesUpgradeIntent, UpgradeGate } from "@app/components/license/UpgradeGate";
import { copyToClipboardOrNotify, createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import { ProjectPermissionCan } from "@app/components/permissions";
import {
  TemplateManagedTooltip,
  useTemplateManagedResources
} from "@app/components/project/TemplateManagedBadge";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  ConfirmationAlertDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  PageHeader,
  PageLoader,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  ProjectPermissionActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub,
  useOrganization,
  useProject,
  useSubscription,
  useUser
} from "@app/context";
import {
  getProjectBaseURL,
  getProjectLabel,
  hidesProjects,
  supportsAssumePrivileges
} from "@app/helpers/project";
import { usePopUp } from "@app/hooks";
import { useDeleteUserFromWorkspace, useGetWorkspaceUserDetails } from "@app/hooks/api";
import { ActorType } from "@app/hooks/api/auditLogs/enums";
import { ProjectType } from "@app/hooks/api/projects/types";
import { ProjectTemplateV2ManagedResourceType } from "@app/hooks/api/projectTemplatesV2";
import { AdditionalPrivilegesRemovedSection } from "@app/pages/project/components/AdditionalPrivilegesRemovedSection";
import {
  FolderAccessSection,
  hasActiveProjectAdminRole
} from "@app/pages/project/components/FolderAccessSection";
import { ProjectAccessControlTabs } from "@app/types/project";

import { MemberPermissionAuditSheet } from "./components/MemberPermissionAuditSheet";
import { MemberProjectAdditionalPrivilegeSection } from "./components/MemberProjectAdditionalPrivilegeSection";
import { MemberRoleDetailsSection } from "./components/MemberRoleDetailsSection";
import { ProjectMemberDetailsSection } from "./components/ProjectMemberDetailsSection";

export const Page = () => {
  const navigate = useNavigate();
  const membershipId = useParams({
    strict: false,
    select: (el) => el.membershipId as string
  });
  const { currentOrg } = useOrganization();
  const { currentProject, projectId } = useProject();
  const templateManagedBy = useTemplateManagedResources(projectId);
  const { subscription } = useSubscription();
  const {
    user: { id: currentUserId }
  } = useUser();

  const {
    data: membershipDetails,
    isPending: isMembershipDetailsLoading,
    isError: isMembershipDetailsError,
    refetch: refetchMembershipDetails
  } = useGetWorkspaceUserDetails(projectId, membershipId, currentProject?.type);

  const removeUserMutation = useDeleteUserFromWorkspace();

  const { handlePopUpToggle, popUp, handlePopUpOpen, handlePopUpClose } = usePopUp([
    "removeMember",
    "upgradePlan",
    "assumePrivileges"
  ] as const);

  const [isPermissionAuditOpen, setIsPermissionAuditOpen] = useState(false);

  const handleRemoveUser = async () => {
    if (!currentOrg?.id || !currentProject?.id || !membershipDetails?.user?.username) return;

    await removeUserMutation.mutateAsync({
      projectId,
      projectType: currentProject?.type,
      usernames: [membershipDetails?.user?.username],
      orgId: currentOrg.id
    });
    createNotification({
      text: `Successfully removed user from ${
        currentProject?.type === ProjectType.CertificateManager ? "Certificate Manager" : "project"
      }`,
      type: "success"
    });
    navigate({
      to: `${getProjectBaseURL(currentProject.type)}/access-management` as const,
      params: {
        projectId: currentProject.id,
        orgId: currentOrg.id
      }
    });
    handlePopUpClose("removeMember");
  };

  if (isMembershipDetailsLoading) {
    return (
      <div className="h-96 w-full">
        <PageLoader />
      </div>
    );
  }

  if (isMembershipDetailsError) {
    return (
      <div className="mx-auto flex max-w-8xl flex-col">
        <Alert variant="danger">
          <CircleAlertIcon />
          <AlertTitle>Could not load user membership</AlertTitle>
          <AlertDescription>
            <span>Retry to load this user and their access details.</span>
            <Button
              size="xs"
              variant="danger"
              onClick={() => refetchMembershipDetails().catch(() => undefined)}
            >
              <RefreshCwIcon />
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  const isOwnProjectMembershipDetails = currentUserId === membershipDetails?.user?.id;
  const managedBy = membershipDetails?.id
    ? templateManagedBy(ProjectTemplateV2ManagedResourceType.Membership, membershipDetails.id)
    : undefined;
  const isCertManager = currentProject?.type === ProjectType.CertificateManager;
  const projectLabel = getProjectLabel(currentProject?.type);
  const isSecretManager = currentProject.type === ProjectType.SecretManager;
  const hasFolderRbacPlan = Boolean(subscription?.secretsFolderRbac);
  const canAssumePrivileges = !isCertManager && supportsAssumePrivileges(currentProject.type);
  let memberDisplayName = "Unnamed User";
  if (membershipDetails) {
    const { firstName, lastName, email, username } = membershipDetails.user;
    memberDisplayName =
      firstName || lastName
        ? `${firstName ?? ""} ${lastName ?? ""}`.trim()
        : email || username || membershipDetails.inviteEmail || "Unnamed User";
  }

  return (
    <div className="@container mx-auto flex max-w-8xl flex-col">
      {membershipDetails ? (
        <>
          <PageHeader
            scope={currentProject.type}
            title={memberDisplayName}
            description={`Configure and manage ${projectLabel.toLowerCase()} access control`}
            backLink={
              <Link
                to={`${getProjectBaseURL(currentProject.type)}/access-management`}
                params={{
                  projectId: currentProject.id,
                  orgId: currentOrg.id
                }}
                search={{
                  selectedTab: ProjectAccessControlTabs.Member
                }}
              >
                <ChevronLeftIcon aria-hidden className="size-4" />
                {hidesProjects(currentProject?.type) ? "Users" : "Project Users"}
              </Link>
            }
          >
            <div className="flex items-center gap-2">
              {!isCertManager && (
                <Button variant="outline" onClick={() => setIsPermissionAuditOpen(true)}>
                  <ShieldIcon />
                  Permission Audit
                </Button>
              )}
              {isOwnProjectMembershipDetails ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant="info" className="ml-2">
                      <InfoIcon />{" "}
                      {hidesProjects(currentProject?.type)
                        ? "Your membership"
                        : "Your project membership"}
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent side="right">
                    {`You cannot modify your own membership. Ask a ${hidesProjects(currentProject?.type) ? projectLabel : "project"} admin to make changes to your membership.`}
                  </TooltipContent>
                </Tooltip>
              ) : (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline">
                      Options
                      <EllipsisIcon />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      onClick={async () => {
                        if (!(await copyToClipboardOrNotify(membershipDetails.user.id))) return;
                        createNotification({
                          text: "User ID copied to clipboard",
                          type: "info"
                        });
                      }}
                    >
                      Copy User ID
                    </DropdownMenuItem>
                    {canAssumePrivileges && (
                      <ProjectPermissionCan
                        I={ProjectPermissionMemberActions.AssumePrivileges}
                        a={subject(ProjectPermissionSub.Member, {
                          userEmail: membershipDetails.user.email
                        })}
                      >
                        {(isAllowed) => (
                          <Tooltip>
                            <TooltipTrigger className="block w-full">
                              <DropdownMenuItem
                                isDisabled={!isAllowed}
                                onClick={() =>
                                  handlePopUpOpen("assumePrivileges", {
                                    userId: membershipDetails.user.id
                                  })
                                }
                              >
                                Assume Privileges
                                {isAllowed && <InfoIcon className="text-muted" />}
                              </DropdownMenuItem>
                            </TooltipTrigger>
                            {isAllowed && (
                              <TooltipContent className="max-w-80" side="left">
                                Assume the privileges of this user, allowing you to replicate their
                                access behavior.
                              </TooltipContent>
                            )}
                          </Tooltip>
                        )}
                      </ProjectPermissionCan>
                    )}
                    <ProjectPermissionCan
                      I={ProjectPermissionMemberActions.Delete}
                      a={ProjectPermissionSub.Member}
                    >
                      {(isAllowed) => (
                        <TemplateManagedTooltip templateName={managedBy}>
                          <DropdownMenuItem
                            variant="danger"
                            isDisabled={!isAllowed || Boolean(managedBy)}
                            onClick={() => handlePopUpOpen("removeMember")}
                          >
                            {`Remove User From ${projectLabel}`}
                          </DropdownMenuItem>
                        </TemplateManagedTooltip>
                      )}
                    </ProjectPermissionCan>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
          </PageHeader>
          <div className="flex flex-col gap-5 @4xl:flex-row">
            <ProjectMemberDetailsSection membership={membershipDetails} />
            <div className="flex min-w-0 flex-1 flex-col gap-y-5">
              <MemberRoleDetailsSection
                membershipDetails={membershipDetails}
                isMembershipDetailsLoading={isMembershipDetailsLoading}
                onOpenUpgradeModal={() =>
                  handlePopUpOpen("upgradePlan", {
                    text: "Assigning custom roles to members can be unlocked if you upgrade to Infisical Enterprise plan.",
                    isEnterpriseFeature: true
                  })
                }
              />
              {!isCertManager && currentProject.isLegacyAdditionalPrivilegesEnabled && (
                <MemberProjectAdditionalPrivilegeSection membershipDetails={membershipDetails} />
              )}
              {isSecretManager &&
                !hasFolderRbacPlan &&
                !hasActiveProjectAdminRole(membershipDetails.roles) &&
                !currentProject.isLegacyAdditionalPrivilegesEnabled && (
                  <AdditionalPrivilegesRemovedSection />
                )}
              {isSecretManager && !hasActiveProjectAdminRole(membershipDetails.roles) && (
                <FolderAccessSection
                  actor={{
                    type: "user",
                    id: membershipDetails.user.id,
                    membershipId: membershipDetails.id,
                    username: membershipDetails.user.username,
                    email: membershipDetails.user.email,
                    firstName: membershipDetails.user.firstName,
                    lastName: membershipDetails.user.lastName
                  }}
                  hideActions={isOwnProjectMembershipDetails}
                />
              )}
            </div>
          </div>
          <ConfirmationAlertDialog
            isOpen={popUp.removeMember.isOpen}
            onOpenChange={(isOpen) => {
              handlePopUpToggle("removeMember", isOpen);
            }}
            title={`Remove ${memberDisplayName} from the ${projectLabel.toLowerCase()}?`}
            description={
              <Alert variant="danger" appearance="borderless">
                <AlertDescription>
                  This user will lose access granted by this membership. This cannot be undone.
                </AlertDescription>
              </Alert>
            }
            confirmKey="remove"
            confirmLabel="Remove User"
            isPending={removeUserMutation.isPending}
            onConfirm={handleRemoveUser}
          />
          <AssumePrivilegesDialog
            isOpen={popUp.assumePrivileges.isOpen}
            onOpenChange={(isOpen) => handlePopUpToggle("assumePrivileges", isOpen)}
            actorType={ActorType.USER}
            actorId={(popUp.assumePrivileges.data as { userId: string })?.userId}
          />
          <UpgradeGate
            paywallKey="project.member-details-by-id"
            isOpen={popUp.upgradePlan.isOpen}
            onOpenChange={(isOpen) => handlePopUpToggle("upgradePlan", isOpen)}
            intent={{
              ...CustomRolesUpgradeIntent,
              isEnterpriseFeature: Boolean(popUp.upgradePlan?.data?.isEnterpriseFeature)
            }}
          />
          {isPermissionAuditOpen && (
            <MemberPermissionAuditSheet
              open={isPermissionAuditOpen}
              onOpenChange={setIsPermissionAuditOpen}
              membershipId={membershipId}
              targetName={memberDisplayName}
            />
          )}
        </>
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>User not found</EmptyTitle>
            <EmptyDescription>
              This membership may have been removed or is no longer available.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </div>
  );
};

export const MemberDetailsByIDPage = () => {
  const { t } = useTranslation();

  return (
    <>
      <PageTitle title={t("page-titles.user")} />
      <link rel="icon" href="/infisical.ico" />
      <ProjectPermissionCan
        passThrough
        renderGuardBanner
        I={ProjectPermissionActions.Read}
        a={ProjectPermissionSub.Member}
      >
        <Page />
      </ProjectPermissionCan>
    </>
  );
};
