import { useState } from "react";
import { subject } from "@casl/ability";
import { useIsMobile } from "@infisical/cipher/hooks/use-mobile";
import { FrameScope } from "@infisical/cipher/lib/frame-context";
import { FilterBar, type FilterBarFilter } from "@infisical/cipher/patterns/filter-bar";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { SmallText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { Link } from "@tanstack/react-router";
import { isAxiosError } from "axios";
import { addDays, differenceInCalendarDays, format, max } from "date-fns";
import { UsersIcon } from "lucide-react";

import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionInsightsActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  SecretReadNotJudgedReason,
  SecretReadStatus,
  type TSecretReadActivity
} from "@app/hooks/api/secretInsights/types";

import { accessLinks } from "../../../../access/links";
import { useOrgPermission, useProjectPermission } from "../../../../access/permissions";
import { useProjectScope } from "../../../../access/project/scope";
import { useV4Adapter } from "../../../../data/adapters";
import type { TSecretAccessList } from "../../../../data/secrets/contract-flows";
import { useV4Session } from "../../../../data/session/contract";
import { useGo } from "../../../../links";
import type { Secret } from "../../secrets-model";
import { GrantAccessDialog } from "./access-grant-dialog";
import { AdditionalPrivilegeSheet, type PrivilegeTarget } from "./access-privilege-sheet";

import styles from "./row-actions.module.css";

type RowType = "user" | "identity" | "group";
type Action = "describe" | "read" | "create" | "edit" | "delete";
type AccessRow = {
  id: string;
  entityId: string;
  membershipId: string;
  type: RowType;
  name: string;
  actions: Action[];
  inherited?: Action[];
  groups?: string[];
};

const permissionColumns: { action: Action; label: string }[] = [
  { action: "describe", label: "Describe" },
  { action: "read", label: "Read Value" },
  { action: "create", label: "Create" },
  { action: "edit", label: "Edit" },
  { action: "delete", label: "Delete" }
];
const typeConfig: Record<
  RowType,
  { label: string; icon?: typeof UsersIcon; name?: "user" | "machine" }
> = {
  user: { label: "User", name: "user" },
  identity: { label: "Machine Identity", name: "machine" },
  group: { label: "Group", icon: UsersIcon }
};
const typeOrder: RowType[] = ["user", "identity", "group"];

const actionsOf = (allowed: ProjectPermissionSecretActions[]): Action[] => {
  const allowedSet = new Set(allowed);
  const has = (...actions: ProjectPermissionSecretActions[]) =>
    actions.some((action) => allowedSet.has(action));
  const actions: Action[] = [];
  if (
    has(
      ProjectPermissionSecretActions.DescribeSecret,
      ProjectPermissionSecretActions.DescribeAndReadValue
    )
  )
    actions.push("describe");
  if (
    has(
      ProjectPermissionSecretActions.ReadValue,
      ProjectPermissionSecretActions.DescribeAndReadValue
    )
  )
    actions.push("read");
  if (has(ProjectPermissionSecretActions.Create)) actions.push("create");
  if (has(ProjectPermissionSecretActions.Edit)) actions.push("edit");
  if (has(ProjectPermissionSecretActions.Delete)) actions.push("delete");
  return actions;
};

const toRows = (list?: TSecretAccessList): AccessRow[] => {
  if (!list) return [];
  const groupsOf = (id: string, key: "userIds" | "identityIds") =>
    list.groups.filter((group) => group[key].includes(id));
  const member =
    (type: "user" | "identity", key: "userIds" | "identityIds") =>
    (entry: TSecretAccessList["users"][number]): AccessRow => {
      const actions = actionsOf(entry.allowedActions);
      const direct = new Set(actions);
      const groups = groupsOf(entry.id, key);
      const inherited = [
        ...new Set(groups.flatMap((group) => actionsOf(group.allowedActions)))
      ].filter((action) => !direct.has(action));
      return {
        id: `${type}-${entry.id}`,
        entityId: entry.id,
        membershipId: entry.membershipId,
        type,
        name: entry.name,
        actions,
        inherited: inherited.length ? inherited : undefined,
        groups: groups.length ? groups.map((group) => group.name) : undefined
      };
    };
  return [
    ...list.users.map(member("user", "userIds")),
    ...list.identities.map(member("identity", "identityIds")),
    ...list.groups.map((group) => ({
      id: `group-${group.id}`,
      entityId: group.id,
      membershipId: group.membershipId,
      type: "group" as const,
      name: group.name,
      actions: actionsOf(group.allowedActions)
    }))
  ];
};

type ReadStatus =
  | { kind: "read"; lastReadAt: string }
  | { kind: "unread"; since: string }
  | { kind: "pending"; reason: string };

const readStatusOf = (activity: TSecretReadActivity, actorId: string): ReadStatus => {
  const actor = activity.actors.find((entry) => entry.actorId === actorId);
  if (actor?.readStatus === SecretReadStatus.Read && actor.lastReadAt)
    return { kind: "read", lastReadAt: actor.lastReadAt };
  if (actor?.readStatus === SecretReadStatus.Unused)
    return { kind: "unread", since: activity.readsTrackedSince };
  if (actor?.notJudgedReason === SecretReadNotJudgedReason.ProjectAdmin)
    return {
      kind: "pending",
      reason: "Project admins can read everything by design, so they don't count as unused access."
    };
  if (actor?.notJudgedReason === SecretReadNotJudgedReason.TrackingTooNew) {
    const judgedAt = max([
      new Date(activity.unusedAccessFrom),
      addDays(new Date(activity.readsTrackedSince), 30),
      addDays(new Date(actor.accessSince), 30)
    ]);
    return {
      kind: "pending",
      reason: `Reads have only been tracked since ${format(new Date(activity.readsTrackedSince), "PP")}. If they still haven't read it, they count as unused access from ${format(judgedAt, "PP")}.`
    };
  }
  if (actor?.notJudgedReason === SecretReadNotJudgedReason.AccessTooNew)
    return {
      kind: "pending",
      reason: `They got access to this secret on ${format(new Date(actor.accessSince), "PP")}, so they haven't had 30 days to read it.`
    };
  if (actor?.notJudgedReason === SecretReadNotJudgedReason.SecretTooNew)
    return {
      kind: "pending",
      reason: "The secret is newer than 30 days, so nobody has had 30 days to read it."
    };
  return { kind: "pending", reason: "Not counted as unused access." };
};

const readDay = (lastReadAt: string) => {
  const days = differenceInCalendarDays(new Date(), new Date(lastReadAt));
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return `${days} days ago`;
};

const useAccessRowControls = (secret: Secret) => {
  const go = useGo();
  const scope = useProjectScope();
  const session = useV4Session();
  const { permission } = useProjectPermission(secret.project);
  const { permission: orgPermission } = useOrgPermission();
  const project = useV4Adapter("secrets").useProject(secret.project);
  const privilegesEnabled = Boolean(project.data?.isLegacyAdditionalPrivilegesEnabled);
  const isSelf = (row: AccessRow) => row.type === "user" && row.entityId === session.user.id;
  const privilegeBlock = (row: AccessRow) => {
    if (!privilegesEnabled) return "Additional privileges are turned off for this project";
    if (isSelf(row)) return "You cannot modify your own privileges";
    const allowed =
      row.type === "user"
        ? permission.can(
            ProjectPermissionMemberActions.AssignAdditionalPrivileges,
            subject(ProjectPermissionSub.Member, { userEmail: row.name })
          )
        : permission.can(
            ProjectPermissionIdentityActions.AssignAdditionalPrivileges,
            subject(ProjectPermissionSub.Identity, { identityId: row.entityId })
          );
    return allowed ? undefined : "You do not have permission to perform this action";
  };
  const manageHref = (row: AccessRow) => {
    if (row.type === "user") return accessLinks.projectMember(scope, row.membershipId);
    if (row.type === "identity") return accessLinks.projectIdentity(scope, row.entityId);
    return accessLinks.projectGroup(scope, row.entityId);
  };
  const menu = (row: AccessRow, onAddPrivilege: (target: PrivilegeTarget) => void) => (
    <>
      {row.type !== "group" && (
        <DropdownMenuItem
          disabledReason={privilegeBlock(row)}
          onSelect={() =>
            onAddPrivilege({
              type: row.type === "user" ? "user" : "identity",
              membershipId: row.membershipId,
              identityId: row.entityId,
              name: row.name
            })
          }
        >
          <Icon name="plus" />
          Add additional privilege
        </DropdownMenuItem>
      )}
      <DropdownMenuItem asChild>
        <Link {...go.link(manageHref(row))} target="_blank">
          <Icon name="external" />
          {isSelf(row) ? "View access" : "Manage access"}
        </Link>
      </DropdownMenuItem>
    </>
  );
  const canGrantAccess =
    orgPermission.can(OrgPermissionMemberActions.Read, OrgPermissionSubjects.Member) &&
    permission.can(ProjectPermissionMemberActions.Create, ProjectPermissionSub.Member) &&
    permission.can(
      ProjectPermissionMemberActions.AssignAdditionalPrivileges,
      ProjectPermissionSub.Member
    ) &&
    permission.can(ProjectPermissionMemberActions.Edit, ProjectPermissionSub.Member);
  let grantBlock: string | undefined;
  if (!canGrantAccess)
    grantBlock =
      "You do not have permission to add members to this project and manage their permissions";
  else if (!privilegesEnabled) grantBlock = "Additional privileges are turned off for this project";
  return {
    grantBlock,
    canAddParentOrgUsers:
      session.organization.isSubOrganization &&
      orgPermission.can(OrgPermissionMemberActions.Create, OrgPermissionSubjects.Member),
    menu
  };
};

export function AccessInsightsSheet({
  open,
  secret,
  environmentLabel,
  onOpenChange
}: {
  open: boolean;
  secret: Secret;
  environmentLabel: string;
  onOpenChange: (open: boolean) => void;
}) {
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<FilterBarFilter[]>([]);
  const [granting, setGranting] = useState(false);
  const [privilegeTarget, setPrivilegeTarget] = useState<PrivilegeTarget>();
  const isMobile = useIsMobile();
  const { grantBlock, canAddParentOrgUsers, menu } = useAccessRowControls(secret);
  const showAll = filters.some(
    (filter) => filter.field === "members" && filter.values[0] === "all"
  );
  const types = new Set(filters.find((filter) => filter.field === "type")?.values);
  const adapter = useV4Adapter("secrets");
  const { permission } = useProjectPermission(secret.project);
  const canReadInsights = permission.can(
    ProjectPermissionInsightsActions.Read,
    ProjectPermissionSub.Insights
  );
  const readActivity = adapter.useSecretReadActivity(
    {
      projectId: secret.project,
      environment: secret.environment,
      secretPath: secret.path,
      secretKey: secret.name
    },
    { enabled: open && canReadInsights }
  );
  let readActivityNote = "Loading read activity";
  if (readActivity.error)
    readActivityNote =
      (isAxiosError(readActivity.error) &&
        (readActivity.error.response?.data as { message?: string } | undefined)?.message) ||
      "Read activity is unavailable.";
  else if (readActivity.data)
    readActivityNote = `Last read counts reads by users and machine identities since ${format(new Date(readActivity.data.readsTrackedSince), "PP")}, including reads through imports and references.`;
  const renderLastRead = (row: AccessRow) => {
    if (row.type === "group") return null;
    if (!row.actions.includes("read") && !row.inherited?.includes("read")) return null;
    if (readActivity.error) return null;
    if (!readActivity.data) return <Skeleton width={80} />;
    const status = readStatusOf(readActivity.data, row.entityId);
    if (status.kind === "read") return readDay(status.lastReadAt);
    if (status.kind === "unread")
      return (
        <Badge tone="warn" reason={`No reads since ${format(new Date(status.since), "PP")}`}>
          No reads
        </Badge>
      );
    return (
      <Badge tone="outline" reason={status.reason}>
        No reads yet
      </Badge>
    );
  };
  const { data: accessList, isPending } = adapter.useSecretAccessList({
    projectId: secret.project,
    environment: secret.environment,
    secretPath: secret.path,
    secretKey: open ? secret.name : "",
    includeAllEntities: showAll
  });
  const rows = toRows(accessList).filter(
    (row) =>
      (showAll || row.actions.length > 0 || Boolean(row.inherited?.length)) &&
      (!types.size || types.has(row.type)) &&
      row.name.toLowerCase().includes(search.trim().toLowerCase())
  );
  const filtered = Boolean(search.trim()) || types.size > 0;
  let empty = (
    <EmptyState
      icon={UsersIcon}
      title="No one has access to this secret"
      actions={
        <Button
          variant="outline"
          onClick={() =>
            setFilters([
              ...filters.filter((filter) => filter.field !== "members"),
              { field: "members", values: ["all"] }
            ])
          }
        >
          Show all members
        </Button>
      }
    />
  );
  if (showAll) empty = <EmptyState icon={UsersIcon} title="This project has no members" />;
  if (filtered)
    empty = (
      <NoResultsState
        size="default"
        filters={types.size > 0}
        onClear={() => {
          setSearch("");
          if (types.size > 0) setFilters([]);
        }}
      />
    );
  const columns: DataTableColumn<AccessRow>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      minWidth: 200,
      text: (row) => row.name,
      render: (row) => (
        <span className={styles.member}>
          <span className={styles.memberIcon}>
            <Icon
              name={typeConfig[row.type].name}
              icon={typeConfig[row.type].icon}
              label={typeConfig[row.type].label}
            />
          </span>
          <span className={styles.truncate} title={row.name}>
            {row.name}
          </span>
          {row.groups && !isMobile && (
            <Tooltip content={`Access through group: ${row.groups.join(", ")}`}>
              <span className={styles.groupCount} data-row-interactive>
                <Icon icon={UsersIcon} size="var(--cipher-size-icon-caption)" />
                {row.groups.length}
              </span>
            </Tooltip>
          )}
        </span>
      )
    },
    ...(canReadInsights
      ? [
          {
            id: "lastRead",
            header: "Last read",
            width: 136,
            render: renderLastRead
          } satisfies DataTableColumn<AccessRow>
        ]
      : []),
    ...permissionColumns.map((column): DataTableColumn<AccessRow> => ({
      id: column.action,
      header: column.label,
      width: 96,
      align: "center",
      render: (row) => {
        if (row.actions.includes(column.action))
          return (
            <span className={styles.permissionYes}>
              <Icon name="check" label="Allowed" />
            </span>
          );
        if (row.inherited?.includes(column.action))
          return (
            <Tooltip content="Inherited from group">
              <span className={styles.permissionYes} data-row-interactive>
                <Icon icon={UsersIcon} label="Inherited from group" />
              </span>
            </Tooltip>
          );
        return (
          <span className={styles.permissionNone}>
            <Icon name="minus" label="No access" />
          </span>
        );
      }
    }))
  ];
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="xl" onOpenAutoFocus={(event) => event.preventDefault()}>
        <SheetHeader>
          <SheetTitle>Secret access insights</SheetTitle>
          <SheetDescription className={styles.subjectLine}>
            <span className={styles.subjectName} data-mono>
              {secret.name}
            </span>
            <Badge tone="outline">{environmentLabel}</Badge>
          </SheetDescription>
        </SheetHeader>
        <SheetBody>
          <Stack gap={16}>
            <FilterBar
              label="Access filters"
              editor="batched"
              searchValue={search}
              search={
                <Input
                  icon="search"
                  width={isMobile ? undefined : "md"}
                  aria-label="Search by name"
                  placeholder={isMobile ? "Search..." : "Search by name..."}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape" || !search) return;
                    event.preventDefault();
                    setSearch("");
                  }}
                />
              }
              fields={[
                {
                  key: "type",
                  label: "Type",
                  type: "multi-select",
                  options: typeOrder.map((type) => ({ value: type, label: typeConfig[type].label }))
                },
                {
                  key: "members",
                  label: "Members",
                  type: "select",
                  options: [
                    { value: "access", label: "With access" },
                    { value: "all", label: "All members" }
                  ]
                }
              ]}
              value={filters}
              onChange={setFilters}
              actions={
                <Button
                  icon={isMobile ? "user-plus" : undefined}
                  iconOnly={isMobile}
                  disabledReason={grantBlock}
                  onClick={() => setGranting(true)}
                >
                  Grant access
                </Button>
              }
            />
            <FrameScope framed>
              <DataTable
                label={`Access to ${secret.name}`}
                rows={rows}
                columns={columns}
                getRowId={(row) => row.id}
                rowLabel={(row) => row.name}
                loading={open && isPending}
                loadingRows={4}
                rowActions={{ renderMenu: (row) => menu(row, setPrivilegeTarget) }}
                empty={empty}
                ghost={false}
              />
            </FrameScope>
            {canReadInsights && <SmallText muted>{readActivityNote}</SmallText>}
          </Stack>
        </SheetBody>
      </SheetContent>
      {granting && (
        <GrantAccessDialog
          secret={secret}
          canAddParentOrgUsers={canAddParentOrgUsers}
          onClose={() => setGranting(false)}
        />
      )}
      {privilegeTarget && (
        <AdditionalPrivilegeSheet
          key={privilegeTarget.membershipId}
          secret={secret}
          target={privilegeTarget}
          onClose={() => setPrivilegeTarget(undefined)}
        />
      )}
    </Sheet>
  );
}
