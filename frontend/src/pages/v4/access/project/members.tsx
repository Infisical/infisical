import { useMemo, useState } from "react";
import { subject } from "@casl/ability";
import { FilterBar, type FilterBarFilter } from "@infisical/cipher/patterns/filter-bar";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { useSearch } from "@tanstack/react-router";
import { UserXIcon } from "lucide-react";

import {
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { ActorType } from "@app/hooks/api/auditLogs/enums";
import type { TWorkspaceUser } from "@app/hooks/api/users/types";

import {
  ManagedBadge,
  ManagedResourceType,
  managedActionsColumn,
  useTemplateManaged
} from "../../components/template-managed";
import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { accessLinks } from "../links";
import { useGo } from "../navigation";
import { useProjectPermission } from "../permissions";
import { failed, saved } from "../toast";
import { Muted, RESTRICTED, RoleBadges, usePagedList } from "../ui";
import { personName, useMemberRoleAccess } from "./member-access";
import { AddMemberDialog } from "./member-add-dialog";
import { type AssumeTarget, AssumePrivilegesDialog, RemoveMemberDialog } from "./member-dialogs";
import { accessLabel, accessNoun, accessThis, canAssumeUserIn, memberDetailId } from "./product";
import { useProjectScope } from "./scope";

import accessStyles from "../access.module.css";

const SELF_REASON = "You cannot modify your own membership";

export const ProjectMembersTab = () => {
  const go = useGo();
  const scope = useProjectScope();
  const { orgId, projectId } = scope;
  const access = useV4Adapter("access");
  const session = useV4Session();
  const { permission } = useProjectPermission(projectId);
  const { roles } = useMemberRoleAccess(projectId);
  const [filters, setFilters] = useState<FilterBarFilter[]>([]);
  const roleFilter = useMemo(
    () => filters.find((filter) => filter.field === "role")?.values ?? [],
    [filters]
  );

  const requesterEmail = useSearch({
    strict: false,
    select: (search) => (search as { requesterEmail?: string }).requesterEmail
  });
  const [adding, setAdding] = useState(() => Boolean(requesterEmail));
  const [removing, setRemoving] = useState<TWorkspaceUser>();
  const [assuming, setAssuming] = useState<AssumeTarget>();
  const members = access.useProjectUsers(
    projectId,
    undefined,
    roleFilter.length ? roleFilter : undefined
  );
  const removeUsers = access.useRemoveProjectUsers();
  const projectTemplate = useTemplateManaged(projectId, ManagedResourceType.Membership);

  const canCreate = permission.can(
    ProjectPermissionMemberActions.Create,
    ProjectPermissionSub.Member
  );
  const canDelete = permission.can(
    ProjectPermissionMemberActions.Delete,
    ProjectPermissionSub.Member
  );
  const assumable = canAssumeUserIn(scope.projectType);
  const canAssume = (member: TWorkspaceUser) =>
    permission.can(
      ProjectPermissionMemberActions.AssumePrivileges,
      subject(ProjectPermissionSub.Member, { userEmail: member.user.email })
    );
  const isSelf = (member: TWorkspaceUser) => member.user.email === session.user.email;

  const rows = useMemo(() => members.data ?? [], [members.data]);
  const list = usePagedList({
    table: "projectMembersTable",
    rows,
    initialSort: { columnId: "name", direction: "asc" },
    matches: (member, needle) =>
      [
        member.user.firstName,
        member.user.lastName,
        member.user.username,
        member.user.email,
        member.inviteEmail
      ].some((value) => value?.toLowerCase().includes(needle)),
    compare: (a, b, column) => {
      const value = (member: TWorkspaceUser) =>
        (column === "email"
          ? member.user.email || member.inviteEmail
          : member.user.firstName
        )?.toLowerCase();
      const [left, right] = [value(a), value(b)];
      if (!left) return 1;
      if (!right) return -1;
      return left.localeCompare(right);
    }
  });

  const columns: DataTableColumn<TWorkspaceUser>[] = [
    {
      id: "name",
      header: "Name",
      sortable: true,
      grow: true,
      render: (member) => (
        <RowLink
          link={go.link(
            accessLinks.projectMember(scope, memberDetailId(scope.projectType, member))
          )}
        >
          {personName(member.user) ?? (member.user.email || member.inviteEmail || <Muted>-</Muted>)}
          {(member.user.isOrgMembershipPending ||
            projectTemplate.isManagedMembership(member.id)) && (
            <span className={accessStyles.linkBadges}>
              {member.user.isOrgMembershipPending && <Badge>Pending</Badge>}
              {projectTemplate.isManagedMembership(member.id) && (
                <ManagedBadge resourceType={ManagedResourceType.Membership} />
              )}
            </span>
          )}
        </RowLink>
      )
    },
    {
      id: "email",
      header: "Email",
      sortable: true,
      grow: true,
      render: (member) => <span>{member.user.email || member.inviteEmail}</span>
    },
    {
      id: "role",
      header: `${accessLabel(scope.projectType, "role")}`,
      render: (member) => <RoleBadges roles={member.roles} />
    }
  ];

  const rowActions: DataTableRowActions<TWorkspaceUser> = {
    menuDisabledReason: (member) => (isSelf(member) ? SELF_REASON : undefined),
    // Without assuming privileges the menu only removes the user, which a template-managed membership can't do.
    renderMenu: (member) =>
      !assumable && projectTemplate.isManagedMembership(member.id) ? undefined : (
        <>
          {assumable && (
            <>
              <DropdownMenuItem
                disabledReason={canAssume(member) ? undefined : RESTRICTED}
                onSelect={() => setAssuming({ id: member.user.id, type: ActorType.USER })}
              >
                <Icon name="user" />
                Assume privileges
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem
            variant="destructive"
            disabledReason={
              (projectTemplate.isManagedMembership(member.id) && projectTemplate.reason) ||
              (canDelete ? undefined : RESTRICTED)
            }
            onSelect={() => setRemoving(member)}
          >
            <Icon icon={UserXIcon} />
            {`Remove user from ${accessNoun(scope.projectType)}`}
          </DropdownMenuItem>
        </>
      )
  };

  // Without assuming privileges the menu only removes the user, which a template-managed membership can't do.
  const managedActions =
    projectTemplate.reason && !assumable
      ? managedActionsColumn({
          actions: rowActions,
          isLocked: (member: TWorkspaceUser) => projectTemplate.isManagedMembership(member.id),
          reason: projectTemplate.reason,
          label: (member) =>
            personName(member.user) ?? (member.user.email || member.inviteEmail || "User")
        })
      : undefined;

  const searching = Boolean(list.search.trim() || roleFilter.length);

  const remove = async () => {
    const member = removing;
    setRemoving(undefined);
    if (!member) return;
    try {
      await removeUsers.mutateAsync({
        orgId,
        usernames: [member.user.username],
        projectId,
        projectType: scope.projectType
      });
      saved(`Successfully removed user from ${accessNoun(scope.projectType)}`);
    } catch (error) {
      failed(`Failed to remove user from ${accessNoun(scope.projectType)}`, error);
    }
  };

  return (
    <Stack gap="toolbar">
      <FilterBar
        editor="batched"
        label={`${accessLabel(scope.projectType, "user")} filters`}
        fields={[
          {
            key: "role",
            label: `${accessLabel(scope.projectType, "role")}`,
            type: "multi-select",
            options: roles.map((role) => ({ value: role.slug, label: role.name }))
          }
        ]}
        value={filters}
        onChange={(next) => {
          setFilters(next);
          list.resetPage();
        }}
        search={
          <Input
            icon="search"
            aria-label={`Search ${accessLabel(scope.projectType, "users").toLowerCase()}...`}
            placeholder={`Search ${accessLabel(scope.projectType, "users").toLowerCase()}...`}
            slashShortcut
            value={list.search}
            onChange={(event) => list.setSearch(event.target.value)}
          />
        }
        actions={
          <Button
            variant="accent"
            icon="user-plus"
            disabledReason={
              canCreate
                ? undefined
                : `You don't have permission to add users to ${accessThis(scope.projectType)}`
            }
            onClick={() => setAdding(true)}
          >
            {`Add users to ${accessNoun(scope.projectType)}`}
          </Button>
        }
      />
      <DataTable
        label={`${accessLabel(scope.projectType, "users")}`}
        rows={list.pageRows}
        columns={managedActions ? [...columns, managedActions] : columns}
        rowActions={managedActions ? undefined : rowActions}
        getRowId={(member) => member.id}
        rowLabel={(member) => member.user.email}
        loading={members.isPending}
        loadingRows={10}
        sort={list.sort}
        onSortChange={list.setSort}
        empty={
          (Boolean(members.error) && (
            <EmptyState ghost={false} size="sm" icon="alert" title="Couldn't load users" />
          )) ||
          (searching ? (
            <NoResultsState
              filters={roleFilter.length > 0}
              onClear={() => {
                list.setSearch("");
                setFilters([]);
              }}
            />
          ) : (
            <EmptyState
              size="sm"
              icon="user"
              title={`No ${accessLabel(scope.projectType, "users").toLowerCase()} found`}
            />
          ))
        }
        pagination={members.isPending ? undefined : list.pagination}
      />
      <AddMemberDialog projectId={projectId} open={adding} onOpenChange={setAdding} />
      <RemoveMemberDialog
        name={removing?.user.username}
        onOpenChange={(next) => !next && setRemoving(undefined)}
        onConfirm={remove}
      />
      <AssumePrivilegesDialog
        projectId={projectId}
        target={assuming}
        onOpenChange={(next) => !next && setAssuming(undefined)}
      />
    </Stack>
  );
};
