import { useCallback, useMemo, useState } from "react";
import { subject } from "@casl/ability";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  ClockAlertIcon,
  ClockIcon,
  FilterIcon,
  InfoIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  SearchIcon,
  UserXIcon
} from "lucide-react";
import { twMerge } from "tailwind-merge";

import { ProjectPermissionCan } from "@app/components/permissions";
import {
  TemplateManagedBadge,
  TemplateManagedTooltip,
  useTemplateManagedResources
} from "@app/components/project/TemplateManagedBadge";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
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
  Popover,
  PopoverContent,
  PopoverTrigger,
  RowLink,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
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
  useUser
} from "@app/context";
import {
  getInstancePinningLink,
  getProjectBaseURL,
  getProjectLabel,
  hidesProjects
} from "@app/helpers/project";
import { formatProjectRoleName } from "@app/helpers/roles";
import {
  getUserTablePreference,
  PreferenceKey,
  setUserTablePreference
} from "@app/helpers/userTablePreferences";
import { usePagination, useResetPageHelper, useScopeVariant } from "@app/hooks";
import { useGetProjectRoles, useGetWorkspaceUsers } from "@app/hooks/api";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import { ProjectType } from "@app/hooks/api/projects/types";
import { ProjectTemplateV2ManagedResourceType } from "@app/hooks/api/projectTemplatesV2";
import { UsePopUpState } from "@app/hooks/usePopUp";

const MAX_ROLES_TO_BE_SHOWN_IN_TABLE = 2;

type Props = {
  handlePopUpOpen: (
    popUpName: keyof UsePopUpState<["removeMember", "assumePrivileges"]>,
    data?: object
  ) => void;
};

enum MembersOrderBy {
  Name = "firstName",
  Email = "email"
}

type Filter = {
  roles: string[];
};

export const MembersTable = ({ handlePopUpOpen }: Props) => {
  const scopeVariant = useScopeVariant();
  const { currentProject } = useProject();
  const { user } = useUser();
  const { currentOrg } = useOrganization();
  const [filter, setFilter] = useState<Filter>({
    roles: []
  });
  const filterRoles = useMemo(() => filter.roles, [filter.roles]);

  const isCertManager = currentProject?.type === ProjectType.CertificateManager;
  const productLabel = getProjectLabel(currentProject?.type);
  const projectsHidden = hidesProjects(currentProject?.type);
  const userId = user?.id || "";
  const projectId = currentProject?.id || "";
  const templateManagedBy = useTemplateManagedResources(projectId);
  const {
    data: projectRoles,
    isPending: isProjectRolesLoading,
    isError: isProjectRolesError,
    refetch: refetchProjectRoles
  } = useGetProjectRoles(projectId, currentProject?.type);

  const {
    search,
    setSearch,
    setPage,
    page,
    perPage,
    setPerPage,
    offset,
    orderDirection,
    orderBy,
    setOrderBy,
    setOrderDirection
  } = usePagination<MembersOrderBy>(MembersOrderBy.Name, {
    initPerPage: getUserTablePreference("projectMembersTable", PreferenceKey.PerPage, 20)
  });

  const handlePerPageChange = (newPerPage: number) => {
    setPerPage(newPerPage);
    setUserTablePreference("projectMembersTable", PreferenceKey.PerPage, newPerPage);
  };

  const {
    data: members = [],
    isPending: isMembersLoading,
    isError: isMembersError,
    refetch: refetchMembers
  } = useGetWorkspaceUsers(projectId, undefined, filterRoles);

  const filteredUsers = useMemo(
    () =>
      members
        ?.filter(
          ({ user: u, inviteEmail }) =>
            u?.firstName?.toLowerCase().includes(search.toLowerCase()) ||
            u?.lastName?.toLowerCase().includes(search.toLowerCase()) ||
            u?.username?.toLowerCase().includes(search.toLowerCase()) ||
            u?.email?.toLowerCase().includes(search.toLowerCase()) ||
            inviteEmail?.toLowerCase().includes(search.toLowerCase())
        )
        .sort((a, b) => {
          const [memberOne, memberTwo] = orderDirection === OrderByDirection.ASC ? [a, b] : [b, a];

          let valueOne: string;
          let valueTwo: string;

          switch (orderBy) {
            case MembersOrderBy.Email:
              valueOne = memberOne.user.email || memberOne.inviteEmail;
              valueTwo = memberTwo.user.email || memberTwo.inviteEmail;
              break;
            case MembersOrderBy.Name:
            default:
              valueOne = memberOne.user.firstName;
              valueTwo = memberTwo.user.firstName;
          }

          if (!valueOne) return 1;
          if (!valueTwo) return -1;

          return valueOne.toLowerCase().localeCompare(valueTwo.toLowerCase());
        }),
    [members, search, orderDirection, orderBy]
  );

  useResetPageHelper({
    totalCount: filteredUsers.length,
    offset,
    setPage
  });

  const handleSort = (column: MembersOrderBy, direction: "ascending" | "descending" | "none") => {
    setOrderBy(column);
    setOrderDirection(direction === "descending" ? OrderByDirection.DESC : OrderByDirection.ASC);
  };

  const getSortDirection = (column: MembersOrderBy) => {
    if (orderBy !== column) return "none" as const;
    return orderDirection === OrderByDirection.ASC
      ? ("ascending" as const)
      : ("descending" as const);
  };

  const isTableFiltered = Boolean(filter.roles.length);

  const handleRoleToggle = useCallback(
    (roleSlug: string) =>
      setFilter((state) => {
        const roles = state.roles || [];

        if (roles.includes(roleSlug)) {
          return { ...state, roles: roles.filter((role) => role !== roleSlug) };
        }
        return { ...state, roles: [...roles, roleSlug] };
      }),
    []
  );

  const filteredUsersPage = filteredUsers.slice(offset, perPage * page);

  return (
    <div>
      <div className="mb-4 flex gap-2">
        <InputGroup className="flex-1">
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={projectsHidden ? "Search users..." : "Search project users..."}
          />
        </InputGroup>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              variant={isTableFiltered ? scopeVariant : "outline"}
              aria-label={isProjectRolesLoading ? "Loading role filters" : "Filter users by role"}
              isDisabled={isProjectRolesLoading || isProjectRolesError}
            >
              <FilterIcon />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>
              {projectsHidden ? "Filter by Role" : `Filter by ${productLabel} Role`}
            </DropdownMenuLabel>
            {projectRoles?.map(({ id, slug, name }) => (
              <DropdownMenuCheckboxItem
                key={id}
                checked={filter.roles.includes(slug)}
                onClick={(e) => {
                  e.preventDefault();
                  handleRoleToggle(slug);
                  setPage(1);
                }}
              >
                {name}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {isProjectRolesError && (
        <Alert variant="danger" className="mb-4">
          <CircleAlertIcon />
          <AlertTitle>Could not load role filters</AlertTitle>
          <AlertDescription>
            <span>Retry to restore role filtering.</span>
            <Button
              size="xs"
              variant="danger"
              onClick={() => refetchProjectRoles().catch(() => undefined)}
            >
              <RefreshCwIcon />
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {isMembersError && (
        <Alert variant="danger">
          <CircleAlertIcon />
          <AlertTitle>Could not load {productLabel.toLowerCase()} users</AlertTitle>
          <AlertDescription>
            <span>Retry to load the membership list.</span>
            <Button
              size="xs"
              variant="danger"
              onClick={() => refetchMembers().catch(() => undefined)}
            >
              <RefreshCwIcon />
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {!isMembersError &&
        (!isMembersLoading && !filteredUsers?.length ? (
          <Empty className="border">
            <EmptyHeader>
              <EmptyTitle>
                {/* eslint-disable-next-line no-nested-ternary */}
                {search || isTableFiltered
                  ? projectsHidden
                    ? "No users match search"
                    : "No project users match search"
                  : projectsHidden
                    ? "No users found"
                    : "No project users found"}
              </EmptyTitle>
              <EmptyDescription>
                {search || isTableFiltered
                  ? "Adjust your search or filter criteria."
                  : "Add users to get started."}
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
                    sortDirection={getSortDirection(MembersOrderBy.Name)}
                    onSortChange={(direction) => handleSort(MembersOrderBy.Name, direction)}
                  >
                    Name
                    <ChevronDownIcon
                      className={twMerge(
                        "transition-transform",
                        orderDirection === OrderByDirection.DESC &&
                          orderBy === MembersOrderBy.Name &&
                          "rotate-180",
                        orderBy !== MembersOrderBy.Name && "opacity-30"
                      )}
                    />
                  </TableHead>
                  <TableHead
                    className="w-1/3"
                    sortDirection={getSortDirection(MembersOrderBy.Email)}
                    onSortChange={(direction) => handleSort(MembersOrderBy.Email, direction)}
                  >
                    Email
                    <ChevronDownIcon
                      className={twMerge(
                        "transition-transform",
                        orderDirection === OrderByDirection.DESC &&
                          orderBy === MembersOrderBy.Email &&
                          "rotate-180",
                        orderBy !== MembersOrderBy.Email && "opacity-30"
                      )}
                    />
                  </TableHead>
                  <TableHead>{projectsHidden ? "Role" : `${productLabel} Role`}</TableHead>
                  <TableHead variant="action" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {isMembersLoading &&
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
                      <TableCell>
                        <Skeleton className="h-4 w-4" />
                      </TableCell>
                    </TableRow>
                  ))}
                {!isMembersLoading &&
                  filteredUsersPage.map((projectMember) => {
                    const { user: u, inviteEmail, id: membershipId, roles } = projectMember;
                    const name =
                      u.firstName || u.lastName ? `${u.firstName} ${u.lastName || ""}` : null;
                    const email = u?.email || inviteEmail;
                    const detailKey = isCertManager ? u.id : membershipId;
                    const managedBy = templateManagedBy(
                      ProjectTemplateV2ManagedResourceType.Membership,
                      membershipId
                    );

                    return (
                      <TableRow key={`membership-${membershipId}`} linked>
                        <TableCell isTruncatable>
                          <div className="flex items-center gap-x-1.5">
                            {name ?? <span className="text-muted">&mdash;</span>}
                            {managedBy && <TemplateManagedBadge templateName={managedBy} />}
                          </div>
                        </TableCell>
                        <TableCell isTruncatable>
                          <RowLink
                            {...(getInstancePinningLink(
                              currentOrg.id,
                              currentProject,
                              `members/${detailKey}`
                            ) ??
                              ({
                                to: `${getProjectBaseURL(currentProject.type)}/members/$membershipId`,
                                params: {
                                  orgId: currentOrg.id,
                                  projectId,
                                  membershipId: detailKey
                                }
                              } as const))}
                            aria-label={email ? undefined : (name ?? u.username)}
                          >
                            {email}
                          </RowLink>
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-1.5">
                            {roles
                              .slice(0, MAX_ROLES_TO_BE_SHOWN_IN_TABLE)
                              .map(
                                ({
                                  role,
                                  customRoleName,
                                  id,
                                  isTemporary,
                                  temporaryAccessEndTime
                                }) => {
                                  const isExpired =
                                    new Date() > new Date(temporaryAccessEndTime || ("" as string));
                                  return (
                                    <Badge key={id} variant={isExpired ? "danger" : "neutral"}>
                                      <span className="capitalize">
                                        {formatProjectRoleName(role, customRoleName)}
                                      </span>
                                      {isTemporary && (
                                        <Tooltip>
                                          <TooltipTrigger>
                                            {isExpired ? <ClockAlertIcon /> : <ClockIcon />}
                                          </TooltipTrigger>
                                          <TooltipContent>
                                            {isExpired ? "Access expired" : "Temporary access"}
                                          </TooltipContent>
                                        </Tooltip>
                                      )}
                                    </Badge>
                                  );
                                }
                              )}
                            {roles.length > MAX_ROLES_TO_BE_SHOWN_IN_TABLE && (
                              <Popover>
                                <Tooltip>
                                  <TooltipTrigger className="flex h-4 items-center">
                                    <PopoverTrigger asChild>
                                      <Badge variant="neutral" asChild>
                                        <button type="button" onClick={(e) => e.stopPropagation()}>
                                          +{roles.length - MAX_ROLES_TO_BE_SHOWN_IN_TABLE}
                                        </button>
                                      </Badge>
                                    </PopoverTrigger>
                                  </TooltipTrigger>
                                  <TooltipContent>Click to view additional roles</TooltipContent>
                                </Tooltip>
                                <PopoverContent
                                  side="right"
                                  className="flex w-auto max-w-sm flex-wrap gap-1.5"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {roles
                                    .slice(MAX_ROLES_TO_BE_SHOWN_IN_TABLE)
                                    .map(
                                      ({
                                        role,
                                        customRoleName,
                                        id,
                                        isTemporary,
                                        temporaryAccessEndTime
                                      }) => {
                                        const isExpired =
                                          new Date() >
                                          new Date(temporaryAccessEndTime || ("" as string));
                                        return (
                                          <Badge
                                            key={id}
                                            className="z-10"
                                            variant={isExpired ? "danger" : "neutral"}
                                          >
                                            <span className="capitalize">
                                              {formatProjectRoleName(role, customRoleName)}
                                            </span>
                                            {isTemporary && (
                                              <Tooltip>
                                                <TooltipTrigger tabIndex={-1}>
                                                  {isExpired ? <ClockAlertIcon /> : <ClockIcon />}
                                                </TooltipTrigger>
                                                <TooltipContent>
                                                  {isExpired
                                                    ? "Access expired"
                                                    : "Temporary access"}
                                                </TooltipContent>
                                              </Tooltip>
                                            )}
                                          </Badge>
                                        );
                                      }
                                    )}
                                </PopoverContent>
                              </Popover>
                            )}
                          </div>
                        </TableCell>
                        <TableCell variant="action">
                          <DropdownMenu>
                            <Tooltip>
                              <TooltipTrigger>
                                <DropdownMenuTrigger asChild>
                                  <IconButton
                                    variant="ghost"
                                    size="xs"
                                    aria-label="Open member actions"
                                    isDisabled={userId === u?.id}
                                    onClick={(e) => e.stopPropagation()}
                                    onKeyDown={(e) => e.stopPropagation()}
                                  >
                                    <MoreHorizontalIcon />
                                  </IconButton>
                                </DropdownMenuTrigger>
                              </TooltipTrigger>
                              {userId === u?.id && (
                                <TooltipContent side="left">
                                  You cannot modify your own membership
                                </TooltipContent>
                              )}
                            </Tooltip>
                            <DropdownMenuContent sideOffset={2} align="end">
                              {!isCertManager && (
                                <ProjectPermissionCan
                                  I={ProjectPermissionMemberActions.AssumePrivileges}
                                  a={subject(ProjectPermissionSub.Member, { userEmail: u?.email })}
                                >
                                  {(isAllowed) => (
                                    <Tooltip>
                                      <TooltipTrigger className="block w-full">
                                        <DropdownMenuItem
                                          isDisabled={!isAllowed}
                                          onClick={(evt) => {
                                            evt.preventDefault();
                                            evt.stopPropagation();
                                            handlePopUpOpen("assumePrivileges", {
                                              userId: u.id
                                            });
                                          }}
                                        >
                                          Assume Privileges
                                          {isAllowed && <InfoIcon className="text-muted" />}
                                        </DropdownMenuItem>
                                      </TooltipTrigger>
                                      {isAllowed && (
                                        <TooltipContent className="max-w-80" side="left">
                                          Assume the privileges of this user, allowing you to
                                          replicate their access behavior.
                                        </TooltipContent>
                                      )}
                                    </Tooltip>
                                  )}
                                </ProjectPermissionCan>
                              )}
                              <ProjectPermissionCan
                                I={ProjectPermissionActions.Delete}
                                a={ProjectPermissionSub.Member}
                              >
                                {(isAllowed) => (
                                  <TemplateManagedTooltip templateName={managedBy}>
                                    <DropdownMenuItem
                                      variant="danger"
                                      isDisabled={!isAllowed || Boolean(managedBy)}
                                      onClick={(evt) => {
                                        evt.preventDefault();
                                        evt.stopPropagation();
                                        handlePopUpOpen("removeMember", {
                                          username: u.username
                                        });
                                      }}
                                    >
                                      <UserXIcon />
                                      {`Remove User From ${productLabel}`}
                                    </DropdownMenuItem>
                                  </TemplateManagedTooltip>
                                )}
                              </ProjectPermissionCan>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    );
                  })}
              </TableBody>
            </Table>
            {Boolean(filteredUsers.length) && (
              <Pagination
                count={filteredUsers.length}
                page={page}
                perPage={perPage}
                onChangePage={setPage}
                onChangePerPage={handlePerPageChange}
              />
            )}
          </>
        ))}
    </div>
  );
};
