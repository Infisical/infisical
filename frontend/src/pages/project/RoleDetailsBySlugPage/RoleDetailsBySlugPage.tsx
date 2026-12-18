import { useTranslation } from "react-i18next";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  ChevronLeftIcon,
  CopyIcon,
  EllipsisIcon,
  InfoIcon,
  LayoutTemplate,
  PencilIcon,
  TrashIcon
} from "lucide-react";

import { copyToClipboardOrNotify, createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import { ProjectPermissionCan } from "@app/components/permissions";
import {
  templateManagedMessage,
  useTemplateManagedResources
} from "@app/components/project/TemplateManagedBadge";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  PageHeader
} from "@app/components/v3";
import {
  ProjectPermissionActions,
  ProjectPermissionSub,
  useOrganization,
  useProject,
  useProjectPermission
} from "@app/context";
import { getProjectBaseURL, hidesProjects } from "@app/helpers/project";
import { useDeleteProjectRole, useGetProjectRoleBySlug } from "@app/hooks/api";
import { ProjectType } from "@app/hooks/api/projects/types";
import { ProjectTemplateV2ManagedResourceType } from "@app/hooks/api/projectTemplatesV2";
import { ProjectMembershipRole } from "@app/hooks/api/roles/types";
import { usePopUp } from "@app/hooks/usePopUp";
import { DeleteProjectRoleDialog } from "@app/pages/project/RoleDetailsBySlugPage/components/DeleteProjectRoleDialog";
import { DuplicateProjectRoleModal } from "@app/pages/project/RoleDetailsBySlugPage/components/DuplicateProjectRoleModal";
import { EditProjectRoleDialog } from "@app/pages/project/RoleDetailsBySlugPage/components/EditProjectRoleDialog";
import { RolePermissionsSection } from "@app/pages/project/RoleDetailsBySlugPage/components/RolePermissionsSection";
import { ProjectAccessControlTabs } from "@app/types/project";

const Page = () => {
  const navigate = useNavigate();
  const roleSlug = useParams({
    strict: false,
    select: (el) => el.roleSlug as string
  });
  const { currentProject } = useProject();
  const { permission } = useProjectPermission();
  const { currentOrg } = useOrganization();
  const projectId = currentProject?.id || "";
  const orgId = currentOrg?.id || "";

  const isCertManager = currentProject?.type === ProjectType.CertificateManager;
  const { data } = useGetProjectRoleBySlug(projectId, roleSlug as string, currentProject?.type);
  const displayName = data?.name ?? "";

  const { mutateAsync: deleteProjectRole, isPending: isDeletingRole } = useDeleteProjectRole();

  const { popUp, handlePopUpOpen, handlePopUpClose, handlePopUpToggle } = usePopUp([
    "role",
    "deleteRole",
    "duplicateRole"
  ] as const);

  const onDeleteRoleSubmit = async () => {
    if (!currentProject?.slug || !data?.id) return;

    await deleteProjectRole({
      projectId,
      // Legacy Certificate Manager custom roles use the generic project-role endpoint.
      id: data.id
    });

    createNotification({
      text: isCertManager ? "Successfully deleted role" : "Successfully deleted project role",
      type: "success"
    });
    handlePopUpClose("deleteRole");
    navigate({
      to: `${getProjectBaseURL(currentProject.type)}/access-management` as const,
      params: {
        projectId,
        orgId
      },
      search: {
        selectedTab: ProjectAccessControlTabs.Roles
      }
    });
  };

  const isCustomRole = !Object.values(ProjectMembershipRole).includes(
    (data?.slug ?? "") as ProjectMembershipRole
  );
  const canEditRole = permission.can(ProjectPermissionActions.Edit, ProjectPermissionSub.Role);
  const templateManagedBy = useTemplateManagedResources(projectId);
  const managedBy = data?.id
    ? templateManagedBy(ProjectTemplateV2ManagedResourceType.Role, data.id)
    : undefined;

  return (
    <div className="mx-auto flex flex-col justify-between text-foreground">
      {data && (
        <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
          <PageHeader
            scope={currentProject.type}
            title={displayName}
            description={
              <>
                {data.slug} {data.description && `- ${data.description}`}
              </>
            }
            backLink={
              <Link
                to={`${getProjectBaseURL(currentProject.type)}/access-management`}
                params={{
                  projectId,
                  orgId
                }}
                search={{
                  selectedTab: ProjectAccessControlTabs.Roles
                }}
              >
                <ChevronLeftIcon aria-hidden className="size-4" />
                {hidesProjects(currentProject?.type) ? "Roles" : "Project Roles"}
              </Link>
            }
          >
            {isCustomRole && (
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
                      if (!(await copyToClipboardOrNotify(data.id))) return;
                      createNotification({
                        text: "Copied ID to clipboard",
                        type: "info"
                      });
                    }}
                  >
                    <CopyIcon />
                    Copy ID
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={async () => {
                      if (!(await copyToClipboardOrNotify(data.slug))) return;
                      createNotification({
                        text: "Copied slug to clipboard",
                        type: "info"
                      });
                    }}
                  >
                    <CopyIcon />
                    Copy Slug
                  </DropdownMenuItem>
                  <ProjectPermissionCan
                    I={ProjectPermissionActions.Edit}
                    a={ProjectPermissionSub.Role}
                  >
                    {(isAllowed) => (
                      <DropdownMenuItem
                        onClick={() =>
                          handlePopUpOpen("role", {
                            roleSlug
                          })
                        }
                        isDisabled={!isAllowed || Boolean(managedBy)}
                      >
                        <PencilIcon />
                        Edit Role
                      </DropdownMenuItem>
                    )}
                  </ProjectPermissionCan>
                  <ProjectPermissionCan
                    I={ProjectPermissionActions.Create}
                    a={ProjectPermissionSub.Role}
                  >
                    {(isAllowed) => (
                      <DropdownMenuItem
                        onClick={() => {
                          handlePopUpOpen("duplicateRole");
                        }}
                        isDisabled={!isAllowed}
                      >
                        <CopyIcon />
                        Duplicate Role
                      </DropdownMenuItem>
                    )}
                  </ProjectPermissionCan>
                  <ProjectPermissionCan
                    I={ProjectPermissionActions.Delete}
                    a={ProjectPermissionSub.Role}
                  >
                    {(isAllowed) => (
                      <DropdownMenuItem
                        variant="danger"
                        onClick={() => handlePopUpOpen("deleteRole")}
                        isDisabled={!isAllowed || Boolean(managedBy)}
                      >
                        <TrashIcon />
                        Delete Role
                      </DropdownMenuItem>
                    )}
                  </ProjectPermissionCan>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </PageHeader>
          <div className="flex flex-col gap-4">
            {managedBy && (
              <Alert variant="info">
                <LayoutTemplate />
                <AlertTitle>Managed by a project template</AlertTitle>
                <AlertDescription>{templateManagedMessage(managedBy)}</AlertDescription>
              </Alert>
            )}
            {isCertManager && isCustomRole && (
              <Alert variant="info">
                <InfoIcon />
                <AlertTitle>Custom roles act as Member in Certificate Manager</AlertTitle>
                <AlertDescription>
                  In the new Certificate Manager flow, access is granted through Application
                  memberships (Admin or Member). Permissions defined here only apply to legacy
                  endpoints — users with this role are treated as Member in Certificate Manager and
                  only see resources inside Applications they are explicitly added to.
                </AlertDescription>
              </Alert>
            )}
            <RolePermissionsSection
              roleSlug={roleSlug}
              isDisabled={!isCustomRole || !canEditRole || Boolean(managedBy)}
            />
          </div>
        </div>
      )}
      <EditProjectRoleDialog
        isOpen={popUp.role.isOpen}
        role={data}
        onOpenChange={(isOpen) => handlePopUpToggle("role", isOpen)}
      />
      <DeleteProjectRoleDialog
        isOpen={popUp.deleteRole.isOpen}
        roleName={data?.name ?? (isCertManager ? "role" : "project role")}
        confirmationKey="confirm"
        isPending={isDeletingRole}
        onOpenChange={(isOpen) => handlePopUpToggle("deleteRole", isOpen)}
        onConfirm={onDeleteRoleSubmit}
      />
      <DuplicateProjectRoleModal
        isOpen={popUp.duplicateRole.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("duplicateRole", isOpen)}
        roleSlug={roleSlug}
      />
    </div>
  );
};

export const RoleDetailsBySlugPage = () => {
  const { t } = useTranslation();
  return (
    <>
      <PageTitle title={t("page-titles.role")} />
      <link rel="icon" href="/infisical.ico" />
      <ProjectPermissionCan
        I={ProjectPermissionActions.Read}
        a={ProjectPermissionSub.Role}
        renderGuardBanner
        passThrough={false}
      >
        <Page />
      </ProjectPermissionCan>
    </>
  );
};
