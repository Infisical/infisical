import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  ChevronDownIcon,
  CopyIcon,
  EyeIcon,
  IdCardIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  TrashIcon,
  WrenchIcon
} from "lucide-react";
import { twMerge } from "tailwind-merge";

import {
  CustomRolesUpgradeIntent,
  FolderAccessControlsUpgradeIntent,
  UpgradeGate
} from "@app/components/license/UpgradeGate";
import { createNotification } from "@app/components/notifications";
import { ProjectPermissionCan } from "@app/components/permissions";
import {
  TemplateManagedBadge,
  templateManagedMessage,
  useTemplateManagedResources
} from "@app/components/project/TemplateManagedBadge";
import {
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DocumentationLinkBadge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Pagination,
  RowLink,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  type TableSortDirection,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  ProjectPermissionActions,
  ProjectPermissionSub,
  useOrganization,
  useProject,
  useProjectPermission,
  useSubscription
} from "@app/context";
import { getInstancePinningLink, getProjectBaseURL, hidesProjects } from "@app/helpers/project";
import { findProjectDefaultRole, isCustomProjectRole } from "@app/helpers/roles";
import {
  getUserTablePreference,
  PreferenceKey,
  setUserTablePreference
} from "@app/helpers/userTablePreferences";
import { usePagination, usePopUp, useResetPageHelper, useScopeVariant } from "@app/hooks";
import { useDeleteProjectRole, useGetProjectRoles, useUpdateProject } from "@app/hooks/api";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import { ProjectType } from "@app/hooks/api/projects/types";
import { ProjectTemplateV2ManagedResourceType } from "@app/hooks/api/projectTemplatesV2";
import { ProjectMembershipRole, TProjectRole } from "@app/hooks/api/roles/types";
import { DeleteProjectRoleDialog } from "@app/pages/project/RoleDetailsBySlugPage/components/DeleteProjectRoleDialog";
import { DuplicateProjectRoleModal } from "@app/pages/project/RoleDetailsBySlugPage/components/DuplicateProjectRoleModal";
import { RoleModal } from "@app/pages/project/RoleDetailsBySlugPage/components/RoleModal";

enum RolesOrderBy {
  Name = "name",
  Slug = "slug",
  Source = "source"
}

type RoleSortState = {
  orderBy: RolesOrderBy | null;
  orderDirection: OrderByDirection;
};

export const ProjectRoleList = () => {
  const scopeVariant = useScopeVariant();
  const { popUp, handlePopUpOpen, handlePopUpClose, handlePopUpToggle } = usePopUp([
    "role",
    "deleteRole",
    "duplicateRole",
    "upgradePlan",
    "folderAccessUpgrade"
  ] as const);
  const { currentProject } = useProject();
  const { currentOrg } = useOrganization();
  const { subscription } = useSubscription();
  const projectId = currentProject?.id || "";
  const isCertManager = currentProject?.type === ProjectType.CertificateManager;
  const supportsDefaultRole = currentProject?.type === ProjectType.SecretManager;
  const { hasProjectRole } = useProjectPermission();
  const isAdmin = hasProjectRole(ProjectMembershipRole.Admin);
  const projectsHidden = hidesProjects(currentProject?.type);
  const canOfferFolderAccess =
    currentProject?.type === ProjectType.SecretManager && !subscription?.secretsFolderRbac;
  const navigate = useNavigate();
  const shouldOpenCreateRole = useSearch({ strict: false, select: (el) => el?.createRole });

  useEffect(() => {
    if (!shouldOpenCreateRole) return;
    handlePopUpOpen(subscription && !subscription.rbac ? "upgradePlan" : "role");
    navigate({ to: ".", search: (prev) => ({ ...prev, createRole: false }), replace: true });
  }, [shouldOpenCreateRole]);

  const { data: roles, isPending: isRolesLoading } = useGetProjectRoles(
    projectId,
    currentProject?.type
  );

  const { mutateAsync: deleteRole, isPending: isDeletingRole } = useDeleteProjectRole();
  const templateManagedBy = useTemplateManagedResources(projectId);
  const defaultRole = findProjectDefaultRole(roles ?? [], currentProject);
  const { mutateAsync: updateProject } = useUpdateProject();

  const handleSetRoleAsDefault = async (defaultMembershipRoleSlug: string) => {
    if (isCustomProjectRole(defaultMembershipRoleSlug) && subscription && !subscription.rbac) {
      handlePopUpOpen("upgradePlan");
      return;
    }

    await updateProject({ projectId, defaultMembershipRoleSlug });
    createNotification({ type: "success", text: "Successfully updated default membership role" });
  };

  const handleRoleDelete = async () => {
    const { id, name } = popUp.deleteRole.data as TProjectRole;
    await deleteRole({
      projectId,
      projectType: currentProject?.type,
      id
    });
    createNotification({
      type: "success",
      text: `${isCertManager ? "Role" : "Project role"} "${name}" deleted`
    });
    handlePopUpClose("deleteRole");
  };

  const [sortState, setSortState] = useState<RoleSortState>({
    orderBy: RolesOrderBy.Source,
    orderDirection: OrderByDirection.ASC
  });
  const { search, setSearch, page, perPage, setPerPage, setPage, offset } =
    usePagination<RolesOrderBy>(RolesOrderBy.Name, {
      initPerPage: getUserTablePreference("projectRolesTable", PreferenceKey.PerPage, 20)
    });

  const handlePerPageChange = (newPerPage: number) => {
    setPerPage(newPerPage);
    setUserTablePreference("projectRolesTable", PreferenceKey.PerPage, newPerPage);
  };

  const filteredRoles = useMemo(() => {
    const matchingRoles =
      roles?.filter((role) => {
        const { slug, name } = role;

        const searchValue = search.trim().toLowerCase();

        return name.toLowerCase().includes(searchValue) || slug.toLowerCase().includes(searchValue);
      }) ?? [];

    if (!sortState.orderBy) return matchingRoles;

    return [...matchingRoles].sort((a, b) => {
      const [roleOne, roleTwo] =
        sortState.orderDirection === OrderByDirection.ASC ? [a, b] : [b, a];

      switch (sortState.orderBy) {
        case RolesOrderBy.Slug:
          return roleOne.slug.toLowerCase().localeCompare(roleTwo.slug.toLowerCase());
        case RolesOrderBy.Source:
          return (
            Number(isCustomProjectRole(roleOne.slug)) - Number(isCustomProjectRole(roleTwo.slug))
          );
        case RolesOrderBy.Name:
        default:
          return roleOne.name.toLowerCase().localeCompare(roleTwo.name.toLowerCase());
      }
    });
  }, [roles, search, sortState]);

  const handleSort = (column: RolesOrderBy, direction: TableSortDirection) => {
    setSortState({
      orderBy: direction === "none" ? null : column,
      orderDirection: direction === "ascending" ? OrderByDirection.ASC : OrderByDirection.DESC
    });
  };

  const getSortDirection = (column: RolesOrderBy): TableSortDirection => {
    if (sortState.orderBy !== column) return "none";
    return sortState.orderDirection === OrderByDirection.ASC ? "ascending" : "descending";
  };

  const filteredRolesPage = filteredRoles.slice(offset, perPage * page);

  useResetPageHelper({
    totalCount: filteredRoles.length,
    offset,
    setPage
  });

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>
            {projectsHidden ? "Roles" : "Project Roles"}
            <DocumentationLinkBadge href="https://infisical.com/docs/documentation/platform/access-controls/role-based-access-controls#project-level-access-controls" />
          </CardTitle>
          <CardDescription>
            {isCertManager
              ? "View built-in roles for Certificate Manager"
              : "Create and manage project roles"}
          </CardDescription>
          {!isCertManager && (
            <CardAction>
              <ProjectPermissionCan
                I={ProjectPermissionActions.Create}
                a={ProjectPermissionSub.Role}
              >
                {(isAllowed) => (
                  <Button
                    variant={scopeVariant}
                    onClick={() =>
                      handlePopUpOpen(subscription && !subscription.rbac ? "upgradePlan" : "role")
                    }
                    isDisabled={!isAllowed}
                  >
                    <PlusIcon />
                    {projectsHidden ? "Add Role" : "Create Custom Project Role"}
                  </Button>
                )}
              </ProjectPermissionCan>
            </CardAction>
          )}
        </CardHeader>
        <CardContent>
          <div className="mb-4">
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon />
              </InputGroupAddon>
              <InputGroupInput
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={projectsHidden ? "Search roles..." : "Search project roles..."}
              />
            </InputGroup>
          </div>
          {!isRolesLoading && !filteredRoles.length ? (
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>
                  {/* eslint-disable-next-line no-nested-ternary */}
                  {roles?.length
                    ? projectsHidden
                      ? "No roles match search"
                      : "No project roles match search"
                    : projectsHidden
                      ? "No roles available"
                      : "This project does not have any roles"}
                </EmptyTitle>
                <EmptyDescription>
                  {/* eslint-disable-next-line no-nested-ternary */}
                  {roles?.length
                    ? "Adjust your search criteria."
                    : isCertManager
                      ? "Built-in roles will appear here."
                      : "Add a role to get started."}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead
                      className="w-1/3"
                      sortDirection={getSortDirection(RolesOrderBy.Name)}
                      onSortChange={(direction) => handleSort(RolesOrderBy.Name, direction)}
                    >
                      Name
                      <ChevronDownIcon
                        className={twMerge(
                          "transition-transform",
                          sortState.orderDirection === OrderByDirection.DESC &&
                            sortState.orderBy === RolesOrderBy.Name &&
                            "rotate-180",
                          sortState.orderBy !== RolesOrderBy.Name && "opacity-30"
                        )}
                      />
                    </TableHead>
                    <TableHead
                      className="w-1/3"
                      sortDirection={getSortDirection(RolesOrderBy.Slug)}
                      onSortChange={(direction) => handleSort(RolesOrderBy.Slug, direction)}
                    >
                      Slug
                      <ChevronDownIcon
                        className={twMerge(
                          "transition-transform",
                          sortState.orderDirection === OrderByDirection.DESC &&
                            sortState.orderBy === RolesOrderBy.Slug &&
                            "rotate-180",
                          sortState.orderBy !== RolesOrderBy.Slug && "opacity-30"
                        )}
                      />
                    </TableHead>
                    <TableHead
                      sortDirection={getSortDirection(RolesOrderBy.Source)}
                      onSortChange={(direction) => handleSort(RolesOrderBy.Source, direction)}
                    >
                      Source
                      <ChevronDownIcon
                        className={twMerge(
                          "transition-transform",
                          sortState.orderDirection === OrderByDirection.DESC &&
                            sortState.orderBy === RolesOrderBy.Source &&
                            "rotate-180",
                          sortState.orderBy !== RolesOrderBy.Source && "opacity-30"
                        )}
                      />
                    </TableHead>
                    <TableHead variant="action">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {isRolesLoading &&
                    Array.from({ length: 10 }).map((_, i) => (
                      <TableRow key={`skeleton-${i + 1}`}>
                        <TableCell>
                          <Skeleton className="h-4 w-full" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-full" />
                        </TableCell>
                        <TableCell>
                          <Skeleton className="h-4 w-full" />
                        </TableCell>
                        <TableCell variant="action">
                          <Skeleton className="ml-auto h-4 w-4" />
                        </TableCell>
                      </TableRow>
                    ))}
                  {filteredRolesPage.map((role) => {
                    const { id, name, slug } = role;
                    const managedBy = templateManagedBy(
                      ProjectTemplateV2ManagedResourceType.Role,
                      id
                    );
                    const isNonMutatable =
                      Boolean(managedBy) ||
                      Object.values(ProjectMembershipRole).includes(slug as ProjectMembershipRole);
                    const isDefaultProjectRole = defaultRole?.id === id;

                    const roleLink =
                      getInstancePinningLink(currentOrg.id, currentProject, `roles/${slug}`) ??
                      ({
                        to: `${getProjectBaseURL(currentProject.type)}/roles/$roleSlug`,
                        params: {
                          orgId: currentOrg.id,
                          projectId: currentProject.id,
                          roleSlug: slug
                        }
                      } as const);

                    return (
                      <TableRow key={`role-list-${id}`} linked>
                        <TableCell isTruncatable>
                          <div className="flex gap-x-1.5">
                            <RowLink {...roleLink}>{name}</RowLink>
                            {managedBy && <TemplateManagedBadge templateName={managedBy} />}
                            {isDefaultProjectRole && (
                              <Tooltip>
                                <TooltipTrigger asChild data-row-interactive>
                                  <Badge variant="info">Default</Badge>
                                </TooltipTrigger>
                                <TooltipContent>
                                  Users added to this project will be assigned the {name} role
                                  unless otherwise specified.
                                </TooltipContent>
                              </Tooltip>
                            )}
                          </div>
                        </TableCell>
                        <TableCell isTruncatable>{slug}</TableCell>
                        <TableCell>
                          <Badge variant="ghost">
                            {isCustomProjectRole(slug) ? (
                              <>
                                <WrenchIcon />
                                Custom
                              </>
                            ) : (
                              <>
                                <ServerIcon />
                                Platform
                              </>
                            )}
                          </Badge>
                        </TableCell>
                        <TableCell variant="action">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <IconButton
                                aria-label={`Open actions for ${name}`}
                                variant="ghost"
                                size="xs"
                                onClick={(event) => event.stopPropagation()}
                              >
                                <MoreHorizontalIcon />
                              </IconButton>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent className="min-w-48" sideOffset={2} align="end">
                              <ProjectPermissionCan
                                I={ProjectPermissionActions.Edit}
                                a={ProjectPermissionSub.Role}
                              >
                                {(isAllowed) => (
                                  <DropdownMenuItem asChild isDisabled={!isAllowed}>
                                    <Link {...roleLink}>
                                      {isNonMutatable ? <EyeIcon /> : <PencilIcon />}
                                      {`${isNonMutatable ? "View" : "Edit"} Role`}
                                    </Link>
                                  </DropdownMenuItem>
                                )}
                              </ProjectPermissionCan>
                              {!isCertManager && (
                                <ProjectPermissionCan
                                  I={ProjectPermissionActions.Create}
                                  a={ProjectPermissionSub.Role}
                                >
                                  {(isAllowed) => (
                                    <DropdownMenuItem
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        handlePopUpOpen("duplicateRole", role);
                                      }}
                                      isDisabled={!isAllowed}
                                    >
                                      <CopyIcon />
                                      Duplicate Role
                                    </DropdownMenuItem>
                                  )}
                                </ProjectPermissionCan>
                              )}
                              {supportsDefaultRole && !isDefaultProjectRole && (
                                <DropdownMenuItem
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    handleSetRoleAsDefault(slug);
                                  }}
                                  isDisabled={!isAdmin}
                                >
                                  <IdCardIcon />
                                  Set as Default Role
                                </DropdownMenuItem>
                              )}
                              {managedBy && (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <div>
                                      <DropdownMenuItem variant="danger" isDisabled>
                                        <TrashIcon />
                                        Delete Role
                                      </DropdownMenuItem>
                                    </div>
                                  </TooltipTrigger>
                                  <TooltipContent side="left" className="max-w-xs">
                                    {templateManagedMessage(managedBy)}
                                  </TooltipContent>
                                </Tooltip>
                              )}
                              {!isNonMutatable && (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <div>
                                      <ProjectPermissionCan
                                        I={ProjectPermissionActions.Delete}
                                        a={ProjectPermissionSub.Role}
                                      >
                                        {(isAllowed) => (
                                          <DropdownMenuItem
                                            variant="danger"
                                            onClick={(event) => {
                                              event.stopPropagation();
                                              handlePopUpOpen("deleteRole", role);
                                            }}
                                            isDisabled={!isAllowed || isDefaultProjectRole}
                                          >
                                            <TrashIcon />
                                            Delete Role
                                          </DropdownMenuItem>
                                        )}
                                      </ProjectPermissionCan>
                                    </div>
                                  </TooltipTrigger>
                                  {isDefaultProjectRole && (
                                    <TooltipContent side="left">
                                      Cannot delete the project&apos;s default role. Set a different
                                      default role to allow deletion.
                                    </TooltipContent>
                                  )}
                                </Tooltip>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
              {Boolean(filteredRoles.length) && (
                <Pagination
                  count={filteredRoles.length}
                  page={page}
                  perPage={perPage}
                  onChangePage={setPage}
                  onChangePerPage={handlePerPageChange}
                />
              )}
            </>
          )}
        </CardContent>
      </Card>
      <RoleModal popUp={popUp} handlePopUpToggle={handlePopUpToggle} />
      <DeleteProjectRoleDialog
        isOpen={popUp.deleteRole.isOpen}
        roleName={
          (popUp?.deleteRole?.data as TProjectRole)?.name ||
          (isCertManager ? "role" : "project role")
        }
        confirmationKey={(popUp?.deleteRole?.data as TProjectRole)?.slug || ""}
        isPending={isDeletingRole}
        onOpenChange={(isOpen) => handlePopUpToggle("deleteRole", isOpen)}
        onConfirm={handleRoleDelete}
      />
      <DuplicateProjectRoleModal
        isOpen={popUp.duplicateRole.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("duplicateRole", isOpen)}
        roleSlug={(popUp?.duplicateRole?.data as TProjectRole)?.slug}
      />
      <UpgradeGate
        paywallKey="project.role"
        isOpen={popUp.upgradePlan.isOpen}
        onOpenChange={(open) => handlePopUpToggle("upgradePlan", open)}
        intent={{
          ...CustomRolesUpgradeIntent,
          isEnterpriseFeature: false
        }}
        alternative={
          canOfferFolderAccess
            ? {
                title: "Only Need Folder-Level Access?",
                description:
                  "Folder access controls grant users and machine identities access to specific environments and folders without a custom role. They're included with Secrets Management Pro.",
                actionLabel: "View Pro Plan",
                onSelect: () => {
                  handlePopUpToggle("upgradePlan", false);
                  handlePopUpOpen("folderAccessUpgrade");
                }
              }
            : undefined
        }
      />
      <UpgradeGate
        paywallKey="project.role.folder-access"
        isOpen={popUp.folderAccessUpgrade.isOpen}
        onOpenChange={(open) => handlePopUpToggle("folderAccessUpgrade", open)}
        intent={FolderAccessControlsUpgradeIntent}
      />
    </>
  );
};
