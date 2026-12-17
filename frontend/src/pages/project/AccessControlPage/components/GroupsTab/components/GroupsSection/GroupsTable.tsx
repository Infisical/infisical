import { useMemo } from "react";
import { format } from "date-fns";
import { ChevronDownIcon, MoreHorizontalIcon, SearchIcon, UserRoundXIcon } from "lucide-react";
import { twMerge } from "tailwind-merge";

import { ProjectPermissionCan } from "@app/components/permissions";
import {
  TemplateManagedBadge,
  TemplateManagedTooltip,
  useTemplateManagedResources
} from "@app/components/project/TemplateManagedBadge";
import {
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
  TableRow
} from "@app/components/v3";
import {
  ProjectPermissionActions,
  ProjectPermissionSub,
  useOrganization,
  useProject
} from "@app/context";
import {
  getInstancePinningLink,
  getProjectBaseURL,
  getProjectLabel,
  hidesProjects
} from "@app/helpers/project";
import {
  getUserTablePreference,
  PreferenceKey,
  setUserTablePreference
} from "@app/helpers/userTablePreferences";
import { usePagination, useResetPageHelper } from "@app/hooks";
import { useListWorkspaceGroups } from "@app/hooks/api";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import { ProjectTemplateV2ManagedResourceType } from "@app/hooks/api/projectTemplatesV2";
import { UsePopUpState } from "@app/hooks/usePopUp";

import { GroupRoles } from "./GroupRoles";

type Props = {
  handlePopUpOpen: (
    popUpName: keyof UsePopUpState<["deleteGroup", "group"]>,
    data?: {
      id?: string;
      name?: string;
    }
  ) => void;
};

enum GroupsOrderBy {
  Name = "name"
}

export const GroupTable = ({ handlePopUpOpen }: Props) => {
  const { currentOrg } = useOrganization();
  const { currentProject } = useProject();
  const productLabel = getProjectLabel(currentProject?.type);
  const projectsHidden = hidesProjects(currentProject?.type);
  const templateManagedBy = useTemplateManagedResources(currentProject.id);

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
    toggleOrderDirection
  } = usePagination(GroupsOrderBy.Name, {
    initPerPage: getUserTablePreference("projectGroupsTable", PreferenceKey.PerPage, 20)
  });

  const handlePerPageChange = (newPerPage: number) => {
    setPerPage(newPerPage);
    setUserTablePreference("projectGroupsTable", PreferenceKey.PerPage, newPerPage);
  };

  const { data: groupMemberships = [], isPending } = useListWorkspaceGroups(
    currentProject?.id || "",
    currentProject?.type
  );

  const filteredGroupMemberships = useMemo(() => {
    const filtered = search
      ? groupMemberships?.filter(
          ({ group: { name, slug } }) =>
            name.toLowerCase().includes(search.toLowerCase()) ||
            slug.toLowerCase().includes(search.toLowerCase())
        )
      : groupMemberships;

    const ordered = [...filtered].sort((a, b) =>
      a.group.name.toLowerCase().localeCompare(b.group.name.toLowerCase())
    );

    return orderDirection === OrderByDirection.ASC ? ordered : ordered.reverse();
  }, [search, groupMemberships, orderBy, orderDirection]);

  useResetPageHelper({
    totalCount: filteredGroupMemberships.length,
    offset,
    setPage
  });

  const filteredGroupMembershipsPage = filteredGroupMemberships.slice(offset, perPage * page);

  return (
    <div>
      <div className="mb-4">
        <InputGroup>
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={projectsHidden ? "Search groups..." : "Search project groups..."}
            aria-label={projectsHidden ? "Search groups" : "Search project groups"}
          />
        </InputGroup>
      </div>
      {!isPending && !filteredGroupMemberships?.length ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>
              {/* eslint-disable-next-line no-nested-ternary */}
              {search
                ? projectsHidden
                  ? "No groups match search"
                  : "No project groups match search"
                : projectsHidden
                  ? "No groups found"
                  : "No project groups found"}
            </EmptyTitle>
            <EmptyDescription>
              {search ? "Adjust your search criteria." : "Add a group to get started."}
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
                  aria-sort={orderDirection === OrderByDirection.ASC ? "ascending" : "descending"}
                  onClick={toggleOrderDirection}
                >
                  Name
                  <ChevronDownIcon
                    className={twMerge(
                      "transition-transform",
                      orderDirection === OrderByDirection.DESC && "rotate-180"
                    )}
                  />
                </TableHead>
                <TableHead>{`${productLabel} Role`}</TableHead>
                <TableHead>Added on</TableHead>
                <TableHead className="w-5">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isPending &&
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
              {!isPending &&
                filteredGroupMembershipsPage.map(
                  ({
                    id: membershipId,
                    group: { id, name, orgId: groupOrgId },
                    roles,
                    createdAt
                  }) => {
                    const isLinkedGroup =
                      groupOrgId != null && currentOrg != null && groupOrgId !== currentOrg.id;
                    const managedBy = templateManagedBy(
                      ProjectTemplateV2ManagedResourceType.Membership,
                      membershipId
                    );
                    return (
                      <TableRow linked key={`st-v3-${id}`}>
                        <TableCell isTruncatable>
                          <div className="flex items-center gap-x-1.5">
                            <RowLink
                              {...(getInstancePinningLink(
                                currentOrg.id,
                                currentProject,
                                `groups/${id}`
                              ) ??
                                ({
                                  to: `${getProjectBaseURL(currentProject.type)}/groups/$groupId`,
                                  params: {
                                    orgId: currentOrg.id,
                                    projectId: currentProject.id,
                                    groupId: id
                                  }
                                } as const))}
                            >
                              {name}
                            </RowLink>
                            {managedBy && <TemplateManagedBadge templateName={managedBy} />}
                          </div>
                        </TableCell>
                        <TableCell>
                          <ProjectPermissionCan
                            I={ProjectPermissionActions.Edit}
                            a={ProjectPermissionSub.Groups}
                          >
                            {(isAllowed) => (
                              <GroupRoles
                                roles={roles}
                                disableEdit={!isAllowed || isLinkedGroup || Boolean(managedBy)}
                                groupId={id}
                                groupName={name}
                              />
                            )}
                          </ProjectPermissionCan>
                        </TableCell>
                        <TableCell>{format(new Date(createdAt), "MMM d, yyyy")}</TableCell>
                        <TableCell data-row-interactive>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <IconButton
                                variant="ghost"
                                size="xs"
                                aria-label={`Actions for ${name}`}
                                onClick={(e) => e.stopPropagation()}
                              >
                                <MoreHorizontalIcon />
                              </IconButton>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent sideOffset={2} align="end">
                              {!isLinkedGroup && (
                                <ProjectPermissionCan
                                  I={ProjectPermissionActions.Delete}
                                  a={ProjectPermissionSub.Groups}
                                >
                                  {(isAllowed) => (
                                    <TemplateManagedTooltip templateName={managedBy}>
                                      <DropdownMenuItem
                                        variant="danger"
                                        isDisabled={!isAllowed || Boolean(managedBy)}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handlePopUpOpen("deleteGroup", {
                                            id,
                                            name
                                          });
                                        }}
                                      >
                                        <UserRoundXIcon />
                                        {`Remove Group From ${productLabel}`}
                                      </DropdownMenuItem>
                                    </TemplateManagedTooltip>
                                  )}
                                </ProjectPermissionCan>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    );
                  }
                )}
            </TableBody>
          </Table>
          {Boolean(filteredGroupMemberships.length) && (
            <Pagination
              count={filteredGroupMemberships.length}
              page={page}
              perPage={perPage}
              onChangePage={setPage}
              onChangePerPage={handlePerPageChange}
            />
          )}
        </>
      )}
    </div>
  );
};
