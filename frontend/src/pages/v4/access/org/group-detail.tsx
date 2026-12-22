import { useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert } from "@infisical/cipher/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  DiscardChangesAlertDialog
} from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Combobox } from "@infisical/cipher/ui/combobox";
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
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { DetailLayout, Stack, Inline } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { Loader } from "@infisical/cipher/ui/loader";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { CopyValue } from "@infisical/cipher/ui/sensitive-editor";
import { useParams } from "@tanstack/react-router";

import {
  OrgPermissionGroupActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import {
  FilterMemberType,
  FilterReturnedMachineIdentities,
  FilterReturnedUsers,
  GroupMembersOrderBy,
  GroupMemberType,
  type TGroup,
  type TGroupMember
} from "@app/hooks/api/groups/types";
import { OrgAccessControlTabSections } from "@app/types/org";

import { copyText } from "../../clipboard";
import { usePageSize } from "../../components/use-page-size";
import { useSearchPending } from "../../components/use-search-pending";
import { useV4Adapter } from "../../data/adapters";
import { TruncatedValue } from "../../networking/truncated-value";
import { useOrgPageScope } from "../../shell/page-scope";
import { accessLinks } from "../links";
import { useGo } from "../navigation";
import { useOrgId, useOrgPermission } from "../permissions";
import { formatDate, orgRoleName, orgRoleSlug } from "../roles";
import { failed, saved, toast } from "../toast";
import {
  AccessRestricted,
  orgPermission,
  EditDetailsButton,
  ListToolbar,
  Muted,
  RESTRICTED,
  type Sort
} from "../ui";
import { GroupDialog } from "./group-dialog";
import { ProjectMembershipsSection } from "./project-memberships";
import { useDebounced } from "./use-debounced";
import { displayName } from "./users";

import css from "./org.module.css";

const memberName = (member: TGroupMember) =>
  member.type === GroupMemberType.USER
    ? (displayName(member.user) ?? member.user.email ?? member.user.username)
    : member.machineIdentity.name;

const memberEmail = (member: TGroupMember) =>
  member.type === GroupMemberType.USER && displayName(member.user)
    ? member.user.email || member.user.username
    : undefined;

const MEMBER_SEARCH_LIMIT = 100;
const MEMBER_PREVIEW_LIMIT = 10;

const AddMembersDialog = ({
  group,
  oidcManaged,
  onOpenChange
}: {
  group: TGroup;
  oidcManaged: boolean;
  onOpenChange: (open: boolean) => void;
}) => {
  const access = useV4Adapter("access");
  const addUser = access.useAddUserToGroup();
  const addIdentity = access.useAddIdentityToGroup();
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounced(search.trim());
  const limit = debouncedSearch ? MEMBER_SEARCH_LIMIT : MEMBER_PREVIEW_LIMIT;
  const { data: usersData, isFetching: usersFetching } = access.useGroupUsers({
    id: group.id,
    groupSlug: oidcManaged ? "" : group.slug,
    offset: 0,
    limit,
    search: debouncedSearch,
    filter: FilterReturnedUsers.NON_MEMBERS
  });
  const { data: identitiesData, isFetching: identitiesFetching } = access.useGroupMachineIdentities(
    {
      id: group.id,
      groupSlug: group.slug,
      offset: 0,
      limit,
      search: debouncedSearch,
      filter: FilterReturnedMachineIdentities.NON_ASSIGNED_MACHINE_IDENTITIES
    }
  );
  const [selected, setSelected] = useState<string[]>([]);
  const [seenLabels, setSeenLabels] = useState<Record<string, string>>({});
  const completed = useRef(false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: selected.length > 0,
    onDiscard: () => onOpenChange(false)
  });
  const options = [
    ...(oidcManaged ? [] : (usersData?.users ?? [])).map((user) => {
      const name = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
      const label = name || user.username;
      return {
        value: `user:${user.username}`,
        label,
        description: user.email && user.email !== label ? user.email : undefined,
        group: "Users"
      };
    }),
    ...(identitiesData?.machineIdentities ?? []).map((identity) => ({
      value: `identity:${identity.id}`,
      label: identity.name,
      group: "Machine identities"
    }))
  ];
  const loading =
    search.trim() !== debouncedSearch || (!oidcManaged && usersFetching) || identitiesFetching;
  const count = selected.length;
  const plural = (n: number) => `${n} member${n === 1 ? "" : "s"}`;

  const select = (values: string[]) => {
    const labels = Object.fromEntries(options.map((option) => [option.value, option.label]));
    setSeenLabels((current) => ({ ...current, ...labels }));
    setSelected(values);
  };

  const assign = async () => {
    const results = await Promise.allSettled(
      selected.map((value) => {
        const [kind, id] = value.split(/:(.*)/s);
        return kind === "user"
          ? addUser.mutateAsync({ groupId: group.id, slug: group.slug, username: id })
          : addIdentity.mutateAsync({ groupId: group.id, slug: group.slug, identityId: id });
      })
    );
    const failedValues = selected.filter((_, index) => results[index].status === "rejected");
    const succeeded = results.length - failedValues.length;
    if (succeeded) saved(`Successfully assigned ${plural(succeeded)} to the group`);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) {
      failed(`Failed to assign ${plural(failedValues.length)} to the group`, failure.reason);
      setSelected(failedValues);
      setSearch("");
      return false;
    }
    completed.current = true;
    onOpenChange(false);
    return true;
  };

  return (
    <>
      <MultiStep
        variant="dialog"
        open
        onOpenChange={(open) => {
          if (open) return;
          if (completed.current) onOpenChange(false);
          else requestDiscard();
        }}
        title="Add group members"
        completeLabel={count ? `Assign ${plural(count)}` : "Assign members"}
        onComplete={assign}
        steps={[
          {
            title: "Members",
            disabledReason: count ? undefined : "Select at least one member first",
            content: (
              <Stack gap={16}>
                {oidcManaged && (
                  <Alert tone="info">
                    Users in this group come from your OIDC provider. Only machine identities can be
                    added here.
                  </Alert>
                )}
                <Field label={oidcManaged ? "Machine identities" : "Members"}>
                  <Combobox
                    multiple
                    label={oidcManaged ? "Machine identities" : "Members"}
                    placeholder={`Search and select ${oidcManaged ? "machine identities" : "users or machine identities"}...`}
                    searchPlaceholder="Search members"
                    options={options}
                    value={selected}
                    onChange={select}
                    onSearch={setSearch}
                    selectedLabels={seenLabels}
                    loading={loading}
                    emptyText={`All ${oidcManaged ? "machine identities" : "members"} are already in the group`}
                    noMatchText="No members match your search"
                  />
                </Field>
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
};

const OIDC_MANAGED = "Managed by your OIDC provider";

const removeReason = (member: TGroupMember, canEdit: boolean, oidcManaged: boolean) => {
  if (!canEdit) return RESTRICTED;
  return member.type === GroupMemberType.USER && oidcManaged ? OIDC_MANAGED : undefined;
};

const RemoveMemberDialog = ({
  group,
  member,
  onClose
}: {
  group: TGroup;
  member: TGroupMember | undefined;
  onClose: () => void;
}) => {
  const access = useV4Adapter("access");
  const removeUser = access.useRemoveUserFromGroup();
  const removeIdentity = access.useRemoveIdentityFromGroup();
  const remove = async (target: TGroupMember) => {
    try {
      if (target.type === GroupMemberType.USER) {
        await removeUser.mutateAsync({
          groupId: group.id,
          slug: group.slug,
          username: target.user.username
        });
        saved(`Successfully removed user ${target.user.username} from the group`);
      } else {
        await removeIdentity.mutateAsync({
          groupId: group.id,
          slug: group.slug,
          identityId: target.machineIdentity.id
        });
        saved(`Successfully removed identity ${target.machineIdentity.name} from the group`);
      }
    } catch (error) {
      failed("Failed to remove member from the group", error);
    }
  };
  return (
    <AlertDialog open={Boolean(member)} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent tone="danger" confirmText="delete">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {`Are you sure you want to remove ${member ? (memberEmail(member) ?? memberName(member)) : ""} from the group?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            They lose any access granted through this group.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={async () => {
              if (member) await remove(member);
              onClose();
            }}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const GroupMembersSection = ({
  group,
  canEdit,
  isLinked
}: {
  group: TGroup;
  canEdit: boolean;
  isLinked: boolean;
}) => {
  const access = useV4Adapter("access");
  const orgId = useOrgId();
  const { data: oidcManaged = false } = access.useOidcManageGroupMemberships(orgId);
  const [search, setSearch] = useState("");
  const [kinds, setKinds] = useState<FilterMemberType[]>([]);
  const [sort, setSort] = useState<Sort>({ columnId: "name", direction: "asc" });
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize("groupMembersTable", 20);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<TGroupMember>();
  const debouncedSearch = useDebounced(search.trim());
  const { data, isPending, isPlaceholderData } = access.useGroupMembers({
    id: group.id,
    groupSlug: group.slug,
    offset: (page - 1) * perPage,
    limit: perPage,
    search: debouncedSearch,
    orderBy: GroupMembersOrderBy.Name,
    orderDirection: sort.direction === "asc" ? OrderByDirection.ASC : OrderByDirection.DESC,
    memberTypeFilter: kinds.length ? kinds : undefined
  });
  const searchPending = useSearchPending(debouncedSearch, isPlaceholderData);
  const members = data?.members ?? [];
  const totalCount = data?.totalCount ?? 0;
  const filtered = Boolean(debouncedSearch || kinds.length);
  const addButton = isLinked ? null : (
    <Button
      variant="accent"
      icon="plus"
      disabledReason={canEdit ? undefined : RESTRICTED}
      onClick={() => setAdding(true)}
    >
      Add member
    </Button>
  );
  const columns: DataTableColumn<TGroupMember>[] = [
    {
      id: "name",
      header: "Name",
      sortable: true,
      grow: true,
      render: (member) => {
        const isUser = member.type === GroupMemberType.USER;
        const email = memberEmail(member);
        return (
          <Inline gap={8} wrap={false}>
            <span
              className={css.typeIcon}
              role="img"
              aria-label={isUser ? "User" : "Machine identity"}
            >
              <Icon name={isUser ? "user" : "machine"} size="var(--cipher-size-icon-small)" />
            </span>
            <span>{memberName(member)}</span>
            {email && <Muted>{`(${email})`}</Muted>}
          </Inline>
        );
      }
    },
    { id: "added", header: "Added on", render: (member) => formatDate(member.joinedGroupAt) }
  ];

  const rowActions: DataTableRowActions<TGroupMember> = {
    renderMenu: (member) => (
      <DropdownMenuItem
        variant="destructive"
        disabledReason={removeReason(member, canEdit, oidcManaged)}
        onSelect={() => setRemoving(member)}
      >
        <Icon name="trash" />
        {member.type === GroupMemberType.USER
          ? "Remove user from group"
          : "Remove identity from group"}
      </DropdownMenuItem>
    )
  };

  return (
    <>
      <Card
        variant="framed"
        title="Group members"
        action={
          <Inline gap={8} wrap={false}>
            <ListToolbar
              search={search}
              pending={searchPending.search}
              onSearch={(value) => {
                setSearch(value);
                setPage(1);
              }}
              placeholder="Search members"
              filter={{
                label: "Filter by member type",
                options: [
                  { value: FilterMemberType.USERS, label: "Users" },
                  { value: FilterMemberType.MACHINE_IDENTITIES, label: "Machine identities" }
                ],
                selected: kinds,
                onToggle: (kind) => {
                  setKinds((current) =>
                    current.includes(kind as FilterMemberType)
                      ? current.filter((k) => k !== kind)
                      : [...current, kind as FilterMemberType]
                  );
                  setPage(1);
                }
              }}
            />
            {addButton}
          </Inline>
        }
      >
        <DataTable
          label={`Members of ${group.name}`}
          rows={members}
          columns={columns}
          rowActions={isLinked ? undefined : rowActions}
          getRowId={(member) => `${member.type}:${member.id}`}
          rowLabel={memberName}
          loading={isPending}
          refreshing={searchPending.results}
          sort={sort}
          onSortChange={(next) => {
            setSort(next);
            setPage(1);
          }}
          pagination={
            !isPending && totalCount > 0 ? (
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
                filters={kinds.length > 0}
                onClear={() => {
                  setSearch("");
                  setKinds([]);
                  setPage(1);
                }}
              />
            ) : (
              <EmptyState size="sm" icon="user" title="This group does not have any members" />
            )
          }
        />
      </Card>
      {adding && (
        <AddMembersDialog group={group} oidcManaged={oidcManaged} onOpenChange={setAdding} />
      )}
      <RemoveMemberDialog group={group} member={removing} onClose={() => setRemoving(undefined)} />
    </>
  );
};

export const OrgGroupDetail = () => {
  const scope = useOrgPageScope();
  const { groupId } = useParams({ from: "/organizations/$orgId/groups/$groupId" });
  const access = useV4Adapter("access");
  const orgId = useOrgId();
  const go = useGo();
  const { permission, isPending: permissionPending } = useOrgPermission();
  const { data, isPending } = access.useGroup(groupId);
  const { data: roles = [] } = access.useOrgRoles(orgId);
  const remove = access.useDeleteGroup();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const back = () => go(accessLinks.org(orgId, OrgAccessControlTabSections.Groups));
  if (permissionPending || isPending) return <Loader size="page" label="Loading group" />;
  if (!permission.can(OrgPermissionGroupActions.Read, OrgPermissionSubjects.Groups))
    return (
      <AccessRestricted
        missing={[orgPermission(OrgPermissionGroupActions.Read, OrgPermissionSubjects.Groups)]}
      />
    );
  const group = data?.group;
  if (!group)
    return (
      <EmptyState
        icon="user"
        title="Group not found"
        actions={
          <Button variant="outline" onClick={back}>
            Back to groups
          </Button>
        }
      />
    );
  const canEdit = permission.can(OrgPermissionGroupActions.Edit, OrgPermissionSubjects.Groups);
  const isLinked = group.orgId !== orgId;
  return (
    <div className={css.detailPage}>
      <Stack gap={24}>
        <PageHeader
          scope={scope}
          breadcrumb={[
            {
              label: "Organization groups",
              link: go.link(accessLinks.org(orgId, OrgAccessControlTabSections.Groups))
            }
          ]}
          title={group.name}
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
                {!isLinked && (
                  <DropdownMenuItem
                    disabledReason={canEdit ? undefined : RESTRICTED}
                    onSelect={() => setEditing(true)}
                  >
                    <Icon name="pencil" />
                    Edit group
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  disabledReason={
                    permission.can(OrgPermissionGroupActions.Delete, OrgPermissionSubjects.Groups)
                      ? undefined
                      : RESTRICTED
                  }
                  onSelect={() => setDeleting(true)}
                >
                  <Icon name="trash" />
                  {isLinked ? "Unlink group" : "Delete group"}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          }
        />
        <DetailLayout
          asideLabel="Details"
          aside={
            <Card
              variant="framed"
              title="Details"
              action={
                !isLinked && (
                  <EditDetailsButton
                    label="Edit group"
                    allowed={canEdit}
                    onClick={() => setEditing(true)}
                  />
                )
              }
            >
              <DataList
                variant="props"
                density="compact"
                items={[
                  ["Name", group.name],
                  [
                    "ID",
                    <TruncatedValue
                      key="id"
                      value={group.id}
                      copyLabel="Copy group ID to clipboard"
                    />
                  ],
                  ["Slug", <CopyValue key="slug" value={group.slug} label="Copy slug" />],
                  ["Organization role", orgRoleName(roles, group)],
                  ["Created", formatDate(group.createdAt)]
                ]}
              />
            </Card>
          }
        >
          <div className={css.column}>
            <GroupMembersSection group={group} canEdit={canEdit} isLinked={isLinked} />
            <ProjectMembershipsSection
              subject="group"
              subjectId={group.id}
              subjectName={group.name}
              canEdit={canEdit}
              canAdd={!isLinked}
            />
          </div>
        </DetailLayout>
      </Stack>
      {editing && (
        <GroupDialog
          group={{
            id: group.id,
            name: group.name,
            slug: group.slug,
            roleSlug: orgRoleSlug(roles, group)
          }}
          roleLabel="Role"
          open
          onOpenChange={setEditing}
        />
      )}
      <AlertDialog open={deleting} onOpenChange={setDeleting}>
        <AlertDialogContent tone="danger" confirmText={isLinked ? "unlink" : "delete"}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {isLinked
                ? `Are you sure you want to unlink the group "${group.name}" from this sub-organization?`
                : `Are you sure you want to delete the group named ${group.name}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>This action is irreversible.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                try {
                  await remove.mutateAsync({ id: group.id, organizationId: orgId });
                  saved(
                    isLinked
                      ? "Successfully unlinked group from sub-organization"
                      : `Successfully deleted the ${group.name} group`
                  );
                  back();
                } catch (error) {
                  failed("Failed to delete group", error);
                  setDeleting(false);
                }
              }}
            >
              {isLinked ? "Unlink" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};
