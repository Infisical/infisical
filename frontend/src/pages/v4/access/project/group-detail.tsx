import { useEffect, useState } from "react";
import { subject } from "@casl/ability";
import { Alert, AlertDescription } from "@infisical/cipher/ui/alert";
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
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { DetailLayout, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { CopyValue } from "@infisical/cipher/ui/sensitive-editor";
import { useParams, useSearch } from "@tanstack/react-router";

import {
  ProjectPermissionActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { supportsAssumePrivileges } from "@app/helpers/project";
import { ActorType } from "@app/hooks/api/auditLogs/enums";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import {
  FilterMemberType,
  GroupMembersOrderBy,
  GroupMemberType,
  type TGroup
} from "@app/hooks/api/groups/types";
import { ProjectAccessControlTabs } from "@app/types/project";

import { copyText } from "../../clipboard";
import {
  ManagedBadge,
  ManagedResourceType,
  useTemplateManaged
} from "../../components/template-managed";
import { usePageSize } from "../../components/use-page-size";
import { useSearchPending } from "../../components/use-search-pending";
import { useV4Adapter } from "../../data/adapters";
import { PageLoader } from "../../shell/project-gate";
import { accessLinks } from "../links";
import { useGo } from "../navigation";
import { useProjectPermission } from "../permissions";
import { formatDate, formatDateTime } from "../roles";
import { failed, saved, toast } from "../toast";
import { AccessRestricted, ListToolbar, RESTRICTED, type Sort, projectPermission } from "../ui";
import { RemoveGroupDialog } from "./group-modal";
import { GroupRoles } from "./group-roles";
import { personName } from "./member-access";
import { accessLabel, accessNoun } from "./product";
import { useProjectScope } from "./scope";

import styles from "./group.module.css";

const ASSUME_CONFIRM = "assume";

type Member = {
  id: string;
  type: GroupMemberType;
  name: string;
  email?: string;
  joinedGroupAt: Date;
};

const AssumeMemberDialog = ({
  projectId,
  member,
  onOpenChange
}: {
  projectId: string;
  member?: Member;
  onOpenChange: (open: boolean) => void;
}) => {
  const scope = useProjectScope();
  const assume = useV4Adapter("access").useAssumeProjectPrivileges();
  const isIdentity = member?.type === GroupMemberType.MACHINE_IDENTITY;
  const noun = isIdentity ? "machine identity" : "user";
  const confirm = async () => {
    if (!member) return;
    try {
      await assume.mutateAsync({
        actorId: member.id,
        actorType: isIdentity ? ActorType.IDENTITY : ActorType.USER,
        projectId
      });
      saved(`${isIdentity ? "Machine identity" : "User"} privilege assumption has started`);
      onOpenChange(false);
      window.location.assign(accessLinks.project(scope));
    } catch (error) {
      failed("Failed to assume privileges", error);
    }
  };
  return (
    <AlertDialog open={Boolean(member)} onOpenChange={onOpenChange}>
      <AlertDialogContent confirmText={ASSUME_CONFIRM}>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Assume privileges of this ${noun}`}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div>
              <Alert tone="warn">
                <AlertDescription>
                  {`Your privileges become this ${noun}'s for one hour.`}
                </AlertDescription>
              </Alert>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="accent"
            onClick={(event) => {
              event.preventDefault();
              confirm();
            }}
          >
            Assume privileges
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const useDebounced = (value: string, delay = 300) => {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return debounced;
};

const GroupMembersCard = ({
  projectId,
  group,
  initialSearch
}: {
  projectId: string;
  group: TGroup;
  initialSearch?: string;
}) => {
  const { permission } = useProjectPermission(projectId);
  const [search, setSearch] = useState(initialSearch ?? "");
  const [typeFilter, setTypeFilter] = useState<FilterMemberType[]>([]);
  const [sort, setSort] = useState<Sort>({ columnId: "name", direction: "asc" });
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize("projectGroupMembersTable", 20);
  const [assuming, setAssuming] = useState<Member>();
  const debouncedSearch = useDebounced(search.trim());

  const query = useV4Adapter("access").useGroupMembers({
    id: group.id,
    groupSlug: group.slug,
    offset: (page - 1) * perPage,
    limit: perPage,
    search: debouncedSearch,
    orderBy: GroupMembersOrderBy.Name,
    orderDirection: sort.direction === "asc" ? OrderByDirection.ASC : OrderByDirection.DESC,
    memberTypeFilter: typeFilter.length ? typeFilter : undefined
  });
  const searchPending = useSearchPending(debouncedSearch, query.isPlaceholderData);
  const totalCount = query.data?.totalCount ?? 0;

  useEffect(() => {
    if (page > 1 && (page - 1) * perPage >= totalCount && !query.isPending) setPage(1);
  }, [page, perPage, totalCount, query.isPending]);

  const members: Member[] = (query.data?.members ?? []).map((member) =>
    member.type === GroupMemberType.USER
      ? {
          id: member.id,
          type: member.type,
          name: personName(member.user) ?? member.user.username,
          email: member.user.email,
          joinedGroupAt: member.joinedGroupAt
        }
      : {
          id: member.machineIdentity.id,
          type: member.type,
          name: member.machineIdentity.name,
          joinedGroupAt: member.joinedGroupAt
        }
  );

  const scope = useProjectScope();
  const assumeBlocked = (member: Member) => {
    if (!supportsAssumePrivileges(scope.projectType)) return RESTRICTED;
    const allowed =
      member.type === GroupMemberType.USER
        ? permission.can(
            ProjectPermissionMemberActions.AssumePrivileges,
            subject(ProjectPermissionSub.Member, { userEmail: member.email ?? "" })
          )
        : permission.can(
            ProjectPermissionIdentityActions.AssumePrivileges,
            ProjectPermissionSub.Identity
          );
    return allowed ? undefined : RESTRICTED;
  };

  const columns: DataTableColumn<Member>[] = [
    {
      id: "name",
      header: "Name",
      sortable: true,
      primary: true,
      grow: true,
      minWidth: 160,
      text: (member) => (member.email ? `${member.name} (${member.email})` : member.name),
      render: (member) => (
        <span>
          <span
            className={styles.memberIcon}
            role="img"
            aria-label={member.type === GroupMemberType.USER ? "User" : "Machine identity"}
          >
            <Icon
              name={member.type === GroupMemberType.USER ? "user" : "machine"}
              size="var(--cipher-size-icon-small)"
            />
          </span>
          {member.name}
          {member.email && <span className={styles.muted}>{` (${member.email})`}</span>}
        </span>
      )
    },
    {
      id: "joined",
      header: "Joined group",
      render: (member) => <span>{formatDate(member.joinedGroupAt)}</span>
    }
  ];

  const rowActions: DataTableRowActions<Member> = {
    inline: [
      {
        label: "Assume privileges",
        icon: "sign-in",
        disabledReason: assumeBlocked,
        onSelect: setAssuming
      }
    ]
  };

  const filtered = Boolean(search.trim()) || typeFilter.length > 0;
  return (
    <>
      <Card
        variant="framed"
        title="Group members"
        action={
          <ListToolbar
            search={search}
            pending={searchPending.search}
            onSearch={(value) => {
              setSearch(value);
              setPage(1);
            }}
            placeholder="Search group members"
            filter={{
              label: "Filter by member type",
              options: [
                { value: FilterMemberType.USERS, label: "Users" },
                { value: FilterMemberType.MACHINE_IDENTITIES, label: "Machine identities" }
              ],
              selected: typeFilter,
              onToggle: (value) => {
                const type = value as FilterMemberType;
                setTypeFilter((current) =>
                  current.includes(type)
                    ? current.filter((item) => item !== type)
                    : [...current, type]
                );
                setPage(1);
              }
            }}
          />
        }
      >
        <DataTable
          label="Group members"
          rows={members}
          columns={columns}
          rowActions={rowActions}
          getRowId={(member) => `${member.type}-${member.id}`}
          rowLabel={(member) => member.email ?? member.name}
          loading={query.isPending}
          refreshing={searchPending.results}
          loadingRows={5}
          sort={sort}
          onSortChange={(next) => {
            setSort(next);
            setPage(1);
          }}
          pagination={
            !query.isPending && totalCount > 0 ? (
              <Pagination
                variant="compact"
                page={page}
                total={totalCount}
                pageSize={perPage}
                pageSizeOptions={[10, 20, 50, 100]}
                onPageChange={setPage}
                onPageSizeChange={(size) => {
                  setPerPage(size);
                  setPage(1);
                }}
              />
            ) : undefined
          }
          empty={
            filtered ? (
              <NoResultsState
                filters={typeFilter.length > 0}
                onClear={() => {
                  setSearch("");
                  setTypeFilter([]);
                  setPage(1);
                }}
              />
            ) : (
              <EmptyState
                size="sm"
                icon="user"
                title="This group doesn't have any members"
                description="Add members from organization access control."
              />
            )
          }
        />
      </Card>
      <AssumeMemberDialog
        projectId={projectId}
        member={assuming}
        onOpenChange={(open) => !open && setAssuming(undefined)}
      />
    </>
  );
};

export const ProjectGroupDetail = () => {
  const scope = useProjectScope();
  const { projectId } = scope;
  const { groupId = "" } = useParams({ strict: false });
  const { username } = useSearch({ strict: false });
  const go = useGo();
  const { permission, isPending: permissionPending } = useProjectPermission(projectId);
  const query = useV4Adapter("access").useProjectGroup(projectId, groupId, scope.projectType);
  const [removing, setRemoving] = useState(false);
  const projectTemplate = useTemplateManaged(projectId, ManagedResourceType.Membership);
  const back = accessLinks.project(scope, ProjectAccessControlTabs.Groups);
  const breadcrumb = [{ label: accessLabel(scope.projectType, "groups"), link: go.link(back) }];

  if (permissionPending || query.isPending) return <PageLoader label="Loading group" />;
  if (!permission.can(ProjectPermissionActions.Read, ProjectPermissionSub.Groups))
    return (
      <Stack gap={24}>
        <PageHeader breadcrumb={breadcrumb} title="Group" />
        <AccessRestricted
          missing={[projectPermission(ProjectPermissionActions.Read, ProjectPermissionSub.Groups)]}
        />
      </Stack>
    );

  const membership = query.data;
  if (!membership)
    return (
      <Stack gap={24}>
        <PageHeader breadcrumb={breadcrumb} title="Group" />
        <EmptyState icon="alert" title="Group not found" />
      </Stack>
    );

  const { group } = membership;
  const lockReason = projectTemplate.isManagedMembership(membership.id)
    ? projectTemplate.reason
    : undefined;
  return (
    <Stack gap={24}>
      <PageHeader
        breadcrumb={breadcrumb}
        title={group.name}
        badges={
          lockReason ? <ManagedBadge resourceType={ManagedResourceType.Membership} /> : undefined
        }
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" iconRight="more">
                Options
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onSelect={async () => {
                  if (await copyText(group.id))
                    toast({ tone: "neutral", title: "Group ID copied to clipboard" });
                }}
              >
                <Icon name="copy" />
                Copy group ID
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabledReason={
                  lockReason ??
                  (permission.can(ProjectPermissionActions.Delete, ProjectPermissionSub.Groups)
                    ? undefined
                    : RESTRICTED)
                }
                onSelect={() => setRemoving(true)}
              >
                <Icon name="trash" />
                {`Remove from ${accessNoun(scope.projectType)}`}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      <DetailLayout
        asideLabel="Details"
        aside={
          <Card variant="framed" title="Details">
            <DataList
              variant="props"
              density="compact"
              items={[
                ["Name", group.name],
                [
                  "ID",
                  <CopyValue key="id" value={group.id} label="Copy group ID">
                    <code>{group.id}</code>
                  </CopyValue>
                ],
                [
                  `${accessLabel(scope.projectType, "role")}`,
                  <GroupRoles
                    key="roles"
                    projectId={projectId}
                    groupId={group.id}
                    groupName={group.name}
                    roles={membership.roles}
                    wrap
                    lockReason={lockReason}
                  />
                ],
                [`Joined ${accessNoun(scope.projectType)}`, formatDateTime(membership.createdAt)]
              ]}
            />
          </Card>
        }
      >
        <GroupMembersCard projectId={projectId} group={group} initialSearch={username} />
      </DetailLayout>
      <RemoveGroupDialog
        projectId={projectId}
        group={removing ? group : undefined}
        onOpenChange={setRemoving}
        onRemoved={() => go(back)}
      />
    </Stack>
  );
};
