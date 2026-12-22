import { useEffect, useMemo, useState } from "react";
import { FilterBar, type FilterBarFilter } from "@infisical/cipher/patterns/filter-bar";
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
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { FloatingActionBar } from "@infisical/cipher/ui/floating-action-bar";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Stack, Inline } from "@infisical/cipher/ui/layout";
import { Link } from "@infisical/cipher/ui/link";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { Popover, PopoverContent, PopoverTrigger } from "@infisical/cipher/ui/popover";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Separator } from "@infisical/cipher/ui/separator";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { InfoIcon, MailIcon, UserCogIcon, UsersIcon } from "lucide-react";

import {
  OrgPermissionGroupActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { findOrgMembershipRole } from "@app/helpers/roles";
import type { TOrgRole } from "@app/hooks/api/roles/types";
import type { TOrgUserAccess, TOrgUserAccessGroup } from "@app/hooks/api/users/types";

import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { accessLinks } from "../links";
import { useGo } from "../navigation";
import { useOrgId, useOrgPermission } from "../permissions";
import { formatDateTime, orgRoleName, orgRoleSlug } from "../roles";
import { failed, saved } from "../toast";
import { Muted, usePagedList, RESTRICTED } from "../ui";
import { useCustomRoleGate } from "./custom-role-gate";
import { type InviteLink, InviteUsersSheet } from "./invite-users-sheet";
import { displayName, useIsSelf } from "./users";

import styles from "../access.module.css";

const GROUP_ONLY = "Access is managed through groups";

const SELF_REASON = "You cannot modify your own membership";

const OIDC_MANAGED = "Managed by your OIDC provider";

const PARENT_MANAGED = "Managed in the parent organization";

type GroupRemoval = { member: TOrgUserAccess; group: TOrgUserAccessGroup };

const usernameOf = (member: TOrgUserAccess) =>
  member.user.username || member.membership?.inviteEmail || member.user.email || "";

const emailOf = (member: TOrgUserAccess) =>
  member.user.email || member.membership?.inviteEmail || member.user.username;

const GroupAccessRow = ({
  member,
  group,
  roles,
  onRemove
}: {
  member: TOrgUserAccess;
  group: TOrgUserAccessGroup;
  roles: readonly TOrgRole[];
  onRemove: (removal: GroupRemoval) => void;
}) => {
  const access = useV4Adapter("access");
  const orgId = useOrgId();
  const go = useGo();
  const { permission } = useOrgPermission();
  const { data: oidcManaged = false } = access.useOidcManageGroupMemberships(orgId);
  const { data, isPending } = access.useGroup(group.id);
  let removeBlock: string | undefined;
  if (!permission.can(OrgPermissionGroupActions.Edit, OrgPermissionSubjects.Groups))
    removeBlock = RESTRICTED;
  else if (oidcManaged) removeBlock = OIDC_MANAGED;
  else if (data && data.group.orgId !== orgId) removeBlock = PARENT_MANAGED;
  return (
    <div className={styles.groupRow}>
      <span className={styles.groupName}>
        <Link link={go.link(accessLinks.orgGroup(orgId, group.id))}>{group.name}</Link>
      </span>
      <span className={styles.groupActions}>
        {group.roles.slice(0, 2).map((role) => (
          <Badge key={role.roleId ?? role.role} tone="soft">
            {orgRoleName(roles, role)}
          </Badge>
        ))}
        {group.roles.length > 2 && (
          <Tooltip
            content={group.roles
              .slice(2)
              .map((role) => orgRoleName(roles, role))
              .join(", ")}
          >
            <Badge tone="outline">{`+${group.roles.length - 2}`}</Badge>
          </Tooltip>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          icon="trash"
          iconOnly
          loading={!removeBlock && isPending}
          disabledReason={removeBlock}
          onClick={() => onRemove({ member, group })}
        >
          {`Remove from ${group.name}`}
        </Button>
      </span>
    </div>
  );
};

const GroupAccessPopover = ({
  member,
  roles,
  onRemove
}: {
  member: TOrgUserAccess;
  roles: readonly TOrgRole[];
  onRemove: (removal: GroupRemoval) => void;
}) => (
  <Popover>
    <PopoverTrigger asChild>
      <Button variant="ghost" size="sm" aria-label="Show groups granting access">
        <Icon icon={UsersIcon} />
        {member.groups.length}
      </Button>
    </PopoverTrigger>
    <PopoverContent align="start" style={{ width: 320 }}>
      <Stack gap={12}>
        <strong>Access details</strong>
        <Stack gap={8}>
          {member.groups.map((group) => (
            <GroupAccessRow
              key={group.id}
              member={member}
              group={group}
              roles={roles}
              onRemove={onRemove}
            />
          ))}
        </Stack>
        {!member.membership && (
          <>
            <Separator />
            <Muted>Remove this user from the groups to revoke access.</Muted>
          </>
        )}
      </Stack>
    </PopoverContent>
  </Popover>
);

const RemoveFromGroupDialog = ({
  removal,
  onClose
}: {
  removal: GroupRemoval | undefined;
  onClose: () => void;
}) => {
  const access = useV4Adapter("access");
  const removeFromGroup = access.useRemoveUserFromGroup();
  const name = removal && (displayName(removal.member.user) ?? emailOf(removal.member));
  const lastRoute = removal && !removal.member.membership && removal.member.groups.length === 1;
  return (
    <AlertDialog open={Boolean(removal)} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent tone="danger" pending={removeFromGroup.isPending}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {removal && `Remove ${name} from ${removal.group.name}?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            They lose every role and project access granted through this group, including in
            sub-organizations it is linked to. A direct membership and other groups are not
            affected.
            {lastRoute &&
              " They have no direct membership or other group here, so they leave this list."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            loading={removeFromGroup.isPending}
            onClick={async () => {
              if (!removal) return;
              try {
                await removeFromGroup.mutateAsync({
                  groupId: removal.group.id,
                  slug: removal.group.slug,
                  username: removal.member.user.username
                });
                saved(`${name} removed from ${removal.group.name}`);
                onClose();
              } catch (error) {
                failed(`Failed to remove ${name} from ${removal.group.name}`, error);
              }
            }}
          >
            Remove from group
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

export const OrgMembersTab = () => {
  const access = useV4Adapter("access");
  const orgId = useOrgId();
  const go = useGo();
  const isSelf = useIsSelf();
  const isSubOrg = useV4Session().organization.isSubOrganization;
  const orgWord = isSubOrg ? "sub-organization" : "organization";
  const customRoleGate = useCustomRoleGate("organization.org-members");
  const { permission } = useOrgPermission();
  const can = (action: OrgPermissionMemberActions) =>
    permission.can(action, OrgPermissionSubjects.Member);
  const { data: members = [], isPending: membersPending } = access.useOrgUsers(orgId);
  const { data: roles = [], isPending: rolesPending } = access.useOrgRoles(orgId);
  const { data: organization } = access.useOrganization(orgId);
  const updateMembership = access.useUpdateOrgMembership();
  const deleteMembership = access.useDeleteOrgMembership();
  const deleteMemberships = access.useDeleteOrgMemberships();
  const inviteUsers = access.useInviteOrgUsers();
  const resendInvite = access.useResendOrgInvite();
  const loading = membersPending || rolesPending;
  const [filters, setFilters] = useState<FilterBarFilter[]>([]);
  const roleFilter = useMemo(
    () => filters.find((filter) => filter.field === "role")?.values ?? [],
    [filters]
  );
  const [selected, setSelected] = useState<string[]>([]);
  const [inviting, setInviting] = useState<{ links?: readonly InviteLink[] }>();
  const { action } = useSearch({ strict: false }) as { action?: string };
  const navigate = useNavigate();
  const canInvite = can(OrgPermissionMemberActions.Create);
  useEffect(() => {
    if (action !== "invite-members") return;
    if (canInvite) setInviting({});
    navigate({
      to: ".",
      search: (prev: Record<string, unknown>) => ({ ...prev, action: "" }),
      replace: true
    } as never);
  }, [action, canInvite, navigate]);
  const [removing, setRemoving] = useState<TOrgUserAccess>();
  const [deactivating, setDeactivating] = useState<TOrgUserAccess>();
  const [bulkRemoving, setBulkRemoving] = useState<TOrgUserAccess[]>();
  const [groupRemoval, setGroupRemoval] = useState<GroupRemoval>();

  const rows = useMemo(
    () =>
      members.filter((member) => {
        if (!roleFilter.length) return true;
        const refs = [
          ...(member.membership ? [member.membership] : []),
          ...member.groups.flatMap((group) => group.roles)
        ];
        return refs.some((ref) => roleFilter.includes(orgRoleSlug(roles, ref)));
      }),
    [members, roles, roleFilter]
  );
  const list = usePagedList({
    table: "orgMembersTable",
    rows,
    initialSort: { columnId: "name", direction: "asc" },
    matches: (member, needle) =>
      [
        member.user.firstName,
        member.user.lastName,
        member.user.username,
        member.user.email,
        member.membership?.inviteEmail
      ].some((value) => value?.toLowerCase().includes(needle)),
    compare: (a, b, column) => {
      const value = (member: TOrgUserAccess) => {
        if (column === "username") return emailOf(member);
        if (column === "role")
          return member.membership ? orgRoleSlug(roles, member.membership) : "";
        return member.user.firstName ?? "";
      };
      const [first, second] = [value(a), value(b)];
      if (!first || !second) return Number(!first) - Number(!second);
      return first.toLowerCase().localeCompare(second.toLowerCase());
    }
  });

  const openMember = (member: TOrgUserAccess) =>
    member.membership && go(accessLinks.orgMember(orgId, member.membership.id));

  const updateMember = async (
    membershipId: string,
    patch: { role?: string; isActive?: boolean },
    success: string
  ) => {
    try {
      await updateMembership.mutateAsync({ organizationId: orgId, membershipId, ...patch });
      saved(success);
    } catch (error) {
      failed("Failed to update user", error);
    }
  };

  const inviteAsDirectMember = async (member: TOrgUserAccess) => {
    const defaultRole = organization
      ? findOrgMembershipRole([...roles], organization.defaultMembershipRole)
      : undefined;
    try {
      const { data } = await inviteUsers.mutateAsync({
        organizationId: orgId,
        inviteeEmails: [member.user.username],
        organizationRoleSlug: defaultRole?.slug ?? "member"
      });
      if (data.completeInviteLinks?.length) {
        setInviting({ links: data.completeInviteLinks });
        return;
      }
      saved("Successfully invited user to the organization.");
    } catch (error) {
      failed("Failed to invite user", error);
    }
  };

  const resend = async (membershipId: string) => {
    try {
      const signupToken = await resendInvite.mutateAsync({ membershipId });
      if (signupToken) {
        setInviting({ links: [signupToken] });
        return;
      }
      saved("Successfully resent org invitation");
    } catch (error) {
      failed("Failed to resend org invitation", error);
    }
  };

  const removeMembers = async (membershipIds: string[], success: string) => {
    try {
      if (membershipIds.length === 1)
        await deleteMembership.mutateAsync({ orgId, membershipId: membershipIds[0] });
      else await deleteMemberships.mutateAsync({ orgId, membershipIds });
      saved(success);
      return true;
    } catch (error) {
      failed("Failed to remove users", error);
      return false;
    }
  };

  const columns: DataTableColumn<TOrgUserAccess>[] = [
    {
      id: "name",
      header: "Name",
      sortable: true,
      grow: true,
      render: (member) => (
        <RowLink
          link={go.link(
            member.membership ? accessLinks.orgMember(orgId, member.membership.id) : undefined
          )}
        >
          {displayName(member.user) ?? <Muted>-</Muted>}
          {(member.membership?.isActive === false || member.user.superAdmin) && (
            <span className={styles.linkBadges}>
              {member.membership?.isActive === false && <Badge>Deactivated</Badge>}
              {member.user.superAdmin && (
                <Badge tone="info">
                  <Icon icon={UserCogIcon} />
                  Server admin
                </Badge>
              )}
            </span>
          )}
        </RowLink>
      )
    },
    {
      id: "username",
      header: "Username",
      sortable: true,
      grow: true,
      render: (member) => (
        <Inline gap={8} wrap={false}>
          <span>{usernameOf(member)}</span>
          {member.membership?.lastLoginAuthMethod && member.membership.lastLoginTime && (
            <Tooltip
              content={`Last login with ${member.membership.lastLoginAuthMethod} on ${formatDateTime(member.membership.lastLoginTime)}`}
            >
              <button type="button" className={styles.rowHint} aria-label="Last login">
                <Icon icon={InfoIcon} size="var(--cipher-size-icon-small)" />
              </button>
            </Tooltip>
          )}
        </Inline>
      )
    },
    {
      id: "groups",
      header: "Groups",
      width: 96,
      render: (member) =>
        member.groups.length ? (
          <span onClick={(event) => event.stopPropagation()} role="presentation">
            <GroupAccessPopover member={member} roles={roles} onRemove={setGroupRemoval} />
          </span>
        ) : null
    },
    {
      id: "role",
      header: "Organization role",
      sortable: true,
      render: (member) => {
        const { membership } = member;
        if (!membership) return <Muted>No direct access</Muted>;
        const self = isSelf(member.user);
        const canEdit = can(OrgPermissionMemberActions.Edit);
        let roleBlock: string | undefined;
        if (self) roleBlock = "You can't change your own role";
        else if (!canEdit) roleBlock = RESTRICTED;
        return (
          <span
            className={styles.roleSelect}
            onClick={(event) => event.stopPropagation()}
            role="presentation"
          >
            <Combobox
              label={`Organization role for ${usernameOf(member)}`}
              value={orgRoleSlug(roles, membership)}
              disabledReason={roleBlock}
              options={roles.map((role) => ({ value: role.slug, label: role.name }))}
              onChange={(role) =>
                !customRoleGate.blocked(role) &&
                updateMember(membership.id, { role }, "Successfully updated user role")
              }
            />
          </span>
        );
      }
    }
  ];

  const rowActions: DataTableRowActions<TOrgUserAccess> = {
    menuDisabledReason: (member) => (isSelf(member.user) ? SELF_REASON : undefined),
    renderMenu: (member) => {
      const { membership } = member;
      const canRemove = can(OrgPermissionMemberActions.Delete);
      const removeReason = membership ? undefined : GROUP_ONLY;
      const remove = (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabledReason={removeReason ?? (canRemove ? undefined : RESTRICTED)}
            onSelect={() => setRemoving(member)}
          >
            <Icon name="trash" />
            {isSubOrg ? "Remove from sub-organization" : "Remove user"}
          </DropdownMenuItem>
        </>
      );
      if (!membership)
        return (
          <>
            <DropdownMenuItem
              disabledReason={can(OrgPermissionMemberActions.Create) ? undefined : RESTRICTED}
              onSelect={() => inviteAsDirectMember(member)}
            >
              <Icon name="user-plus" />
              Invite as direct member
            </DropdownMenuItem>
            {remove}
          </>
        );
      const pending =
        membership.isActive &&
        (membership.status === "invited" || membership.status === "verified");
      return (
        <>
          <DropdownMenuItem
            disabledReason={can(OrgPermissionMemberActions.Edit) ? undefined : RESTRICTED}
            onSelect={() => openMember(member)}
          >
            <Icon name="settings" />
            Edit user
          </DropdownMenuItem>
          {pending && !isSubOrg && (
            <DropdownMenuItem
              disabledReason={can(OrgPermissionMemberActions.Create) ? undefined : RESTRICTED}
              onSelect={() => resend(membership.id)}
            >
              <Icon icon={MailIcon} />
              Resend invite
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            disabledReason={can(OrgPermissionMemberActions.Edit) ? undefined : RESTRICTED}
            onSelect={() => {
              if (!membership.isActive) {
                updateMember(
                  membership.id,
                  { isActive: true },
                  "Successfully activated user in organization"
                );
                return;
              }
              setDeactivating(member);
            }}
          >
            <Icon name="user" />
            {membership.isActive ? "Deactivate user" : "Activate user"}
          </DropdownMenuItem>
          {remove}
        </>
      );
    }
  };

  const direct = members.flatMap((member) => (member.membership ? [member.membership.id] : []));
  const selectedMembers = members.filter(
    (member) => member.membership && selected.includes(member.membership.id)
  );
  const searching = Boolean(list.search.trim() || roleFilter.length);
  const canCreate = can(OrgPermissionMemberActions.Create);

  return (
    <Stack gap="toolbar">
      <FilterBar
        label="Organization user filters"
        editor="batched"
        fields={[
          {
            key: "role",
            label: "Organization role",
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
            aria-label={`Search ${orgWord} users...`}
            placeholder={`Search ${orgWord} users...`}
            slashShortcut
            value={list.search}
            onChange={(event) => list.setSearch(event.target.value)}
          />
        }
        actions={
          <Button
            variant="accent"
            icon="user-plus"
            disabledReason={canCreate ? undefined : RESTRICTED}
            onClick={() => setInviting({})}
          >
            {isSubOrg ? "Add" : "Invite"}
          </Button>
        }
      />
      <DataTable
        label="Organization users"
        rows={list.pageRows}
        columns={columns}
        rowActions={rowActions}
        getRowId={(member) => member.membership?.id ?? member.user.id}
        rowLabel={usernameOf}
        loading={loading}
        loadingRows={10}
        sort={list.sort}
        onSortChange={list.setSort}
        selectable
        selectedIds={selected}
        onSelectionChange={setSelected}
        actionBar={
          <FloatingActionBar
            label="Selected user actions"
            count={selected.length}
            total={direct.length}
            onSelectAll={() => setSelected(direct)}
            onClear={() => setSelected([])}
            noun={selected.length === 1 ? "user" : "users"}
            actions={[
              {
                label: "Remove",
                icon: "trash",
                danger: true,
                disabled: !can(OrgPermissionMemberActions.Delete),
                onClick: () => selectedMembers.length && setBulkRemoving(selectedMembers)
              }
            ]}
          />
        }
        selectionDisabledReason={(member) => (member.membership ? undefined : GROUP_ONLY)}
        empty={
          searching ? (
            <NoResultsState
              filters={roleFilter.length > 0}
              onClear={() => {
                list.setSearch("");
                setFilters([]);
              }}
            />
          ) : (
            <EmptyState size="sm" icon="user" title={`No ${orgWord} users found`} />
          )
        }
        pagination={loading ? undefined : list.pagination}
      />

      {customRoleGate.upgradeGate}
      <InviteUsersSheet
        key={inviting?.links ? "links" : "form"}
        open={Boolean(inviting)}
        links={inviting?.links}
        subOrg={isSubOrg}
        onOpenChange={(open) => !open && setInviting(undefined)}
      />
      <AlertDialog
        open={Boolean(removing)}
        onOpenChange={(open) => !open && setRemoving(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText="delete">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {`Are you sure you want to remove member with username ${removing ? usernameOf(removing) : ""}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>They lose access to the organization.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                if (removing?.membership)
                  await removeMembers(
                    [removing.membership.id],
                    "Successfully removed user from org"
                  );
                setRemoving(undefined);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <RemoveFromGroupDialog removal={groupRemoval} onClose={() => setGroupRemoval(undefined)} />
      <AlertDialog
        open={Boolean(deactivating)}
        onOpenChange={(open) => !open && setDeactivating(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText="deactivate">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {`Are you sure you want to deactivate member with username ${deactivating ? usernameOf(deactivating) : ""}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>They lose access until reactivated.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                if (deactivating?.membership)
                  await updateMember(
                    deactivating.membership.id,
                    { isActive: false },
                    "Successfully deactivated user in organization"
                  );
                setDeactivating(undefined);
              }}
            >
              Deactivate
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={Boolean(bulkRemoving)}
        onOpenChange={(open) => !open && setBulkRemoving(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText="remove">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Are you sure you want to remove the following members?
            </AlertDialogTitle>
            <AlertDialogDescription>They lose access to the organization.</AlertDialogDescription>
          </AlertDialogHeader>
          <Stack gap={8}>
            <ul className={styles.removeList}>
              {bulkRemoving?.map((member) => {
                const self = isSelf(member.user);
                const name = displayName(member.user);
                const email = emailOf(member);
                return (
                  <li key={member.user.id} data-ignored={self || undefined}>
                    <span>{name ? `${name} (${email})` : email}</span>
                    {self && (
                      <Badge reason="You cannot remove yourself from this organization" tone="bad">
                        Ignored
                      </Badge>
                    )}
                  </li>
                );
              })}
            </ul>
          </Stack>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                const ids = (bulkRemoving ?? [])
                  .filter((member) => !isSelf(member.user))
                  .flatMap((member) => (member.membership ? [member.membership.id] : []));
                const ok =
                  !ids.length ||
                  (await removeMembers(ids, "Successfully removed users from organization"));
                setBulkRemoving(undefined);
                if (ok) setSelected([]);
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Stack>
  );
};
