import { useCallback, useEffect, useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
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
import { useNavigate, useSearch } from "@tanstack/react-router";
import { WrenchIcon } from "lucide-react";

import { CustomRolesUpgradeIntent } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import { FolderAccessControlsUpgradeIntent } from "@app/components/license/UpgradeGate/upgrade-intents";
import {
  ProjectPermissionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { findProjectDefaultRole, isCustomProjectRole } from "@app/helpers/roles";
import { ProjectType } from "@app/hooks/api/projects/types";
import { ProjectTemplateV2ManagedResourceType } from "@app/hooks/api/projectTemplatesV2/types";
import type { TProjectRole } from "@app/hooks/api/roles/types";

import { useV4Adapter } from "../../data/adapters";
import { UpgradeGate } from "../../license";
import { useBillingSubscription } from "../../license/product-icon";
import { accessLinks } from "../links";
import { useGo } from "../navigation";
import { useProjectPermission } from "../permissions";
import { failed, saved } from "../toast";
import { RESTRICTED, usePagedList } from "../ui";
import { accessLabel } from "./product";
import { RoleListRoleSheet, type RoleSheetMode } from "./role-list-role-sheet";
import { useProjectScope } from "./scope";
import {
  TemplateManagedBadge,
  templateManagedReason,
  useTemplateManagedLookup
} from "./template-managed";

import accessStyles from "../access.module.css";
import styles from "./tokens-roles.module.css";

type ProjectRoleRow = Omit<TProjectRole, "permissions">;

const DEFAULT_REASON =
  "Cannot delete the project's default role. Set a different default role to allow deletion.";

export const ProjectRolesTab = () => {
  const scope = useProjectScope();
  const { projectId } = scope;
  const go = useGo();
  const access = useV4Adapter("access");
  const { permission } = useProjectPermission(projectId);
  const { data: roles = [], isPending } = access.useProjectRoles(projectId, scope.projectType);
  const deleteRole = access.useDeleteProjectRole();
  const templateManagedBy = useTemplateManagedLookup(
    access.useTemplateManagedResources(projectId).data
  );
  const managedBy = (role: ProjectRoleRow) =>
    templateManagedBy(ProjectTemplateV2ManagedResourceType.Role, role.id);
  const projectSettings = useV4Adapter("projectSettings");
  const project = projectSettings.useProject(projectId).data;
  const updateProject = projectSettings.useUpdateProject();
  const navigate = useNavigate();
  const createRequested = useSearch({
    strict: false,
    select: (search) => Boolean((search as { createRole?: boolean }).createRole)
  });
  const [sheet, setSheet] = useState<{ open: boolean; mode: RoleSheetMode; key: number }>({
    open: false,
    mode: { kind: "create" },
    key: 0
  });
  const [deleting, setDeleting] = useState<ProjectRoleRow>();
  const [upgrade, setUpgrade] = useState<"rbac" | "folder-access">();
  const subscription = useBillingSubscription();
  const isCertManager = scope.projectType === ProjectType.CertificateManager;
  const canOfferFolderAccess =
    scope.projectType === ProjectType.SecretManager && !subscription?.secretsFolderRbac;
  const canCreate = permission.can(ProjectPermissionActions.Create, ProjectPermissionSub.Role);
  const canEdit = permission.can(ProjectPermissionActions.Edit, ProjectPermissionSub.Role);
  const canDelete = permission.can(ProjectPermissionActions.Delete, ProjectPermissionSub.Role);
  const isAdmin = Boolean(projectSettings.useMembershipFacts(projectId).data?.isAdmin);
  const supportsDefaultRole = scope.projectType === ProjectType.SecretManager;
  const defaultRole = findProjectDefaultRole(roles, project);
  const isDefault = (role: ProjectRoleRow) => defaultRole?.id === role.id;

  const openSheet = useCallback(
    (mode: RoleSheetMode) => {
      if (subscription && !subscription.rbac) {
        setUpgrade("rbac");
        return;
      }
      setSheet((current) => ({ open: true, mode, key: current.key + 1 }));
    },
    [subscription]
  );
  const hasRbac = subscription?.rbac;
  const createReady = canCreate && !isCertManager && hasRbac !== undefined;
  useEffect(() => {
    if (!createRequested || !createReady) return;
    if (hasRbac)
      setSheet((current) => ({ open: true, mode: { kind: "create" }, key: current.key + 1 }));
    else setUpgrade("rbac");
    navigate({
      to: ".",
      search: ((prev: Record<string, unknown>) => ({ ...prev, createRole: false })) as never,
      replace: true
    });
  }, [createRequested, createReady, hasRbac, navigate]);

  const openRole = (role: ProjectRoleRow) => go(accessLinks.projectRole(scope, role.slug));

  const list = usePagedList<ProjectRoleRow>({
    table: "projectRolesTable",
    rows: roles,
    initialSort: { columnId: "source", direction: "asc" },
    matches: (role, needle) =>
      role.name.toLowerCase().includes(needle) || role.slug.toLowerCase().includes(needle),
    compare: (a, b, column) => {
      if (column === "source")
        return Number(isCustomProjectRole(a.slug)) - Number(isCustomProjectRole(b.slug));
      if (column === "slug") return a.slug.toLowerCase().localeCompare(b.slug.toLowerCase());
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    }
  });

  const setDefault = async (role: ProjectRoleRow) => {
    if (isCustomProjectRole(role.slug) && subscription && !subscription.rbac) {
      setUpgrade("rbac");
      return;
    }
    try {
      await updateProject.mutateAsync({ projectId, defaultMembershipRoleSlug: role.slug });
      saved("Successfully updated default membership role");
    } catch (error) {
      failed("Failed to update default membership role", error);
    }
  };

  const remove = async (role: ProjectRoleRow) => {
    try {
      await deleteRole.mutateAsync({ projectId, projectType: scope.projectType, id: role.id });
      saved(`${accessLabel(scope.projectType, "role")} "${role.name}" deleted`);
    } catch (error) {
      failed(`Failed to delete ${accessLabel(scope.projectType, "role").toLowerCase()}`, error);
    }
  };

  const columns: DataTableColumn<ProjectRoleRow>[] = [
    {
      id: "name",
      header: "Name",
      sortable: true,
      grow: true,
      render: (role) => (
        <RowLink link={go.link(accessLinks.projectRole(scope, role.slug))}>
          {role.name}
          {(isDefault(role) || managedBy(role)) && (
            <span className={accessStyles.linkBadges}>
              {isDefault(role) && (
                <Badge
                  reason={`Users added to this project will be assigned the ${role.name} role unless otherwise specified.`}
                  tone="info"
                >
                  Default
                </Badge>
              )}
              {managedBy(role) && <TemplateManagedBadge templateName={managedBy(role) ?? ""} />}
            </span>
          )}
        </RowLink>
      )
    },
    {
      id: "slug",
      header: "Slug",
      sortable: true,
      grow: true,
      render: (role) => <span>{role.slug}</span>
    },
    {
      id: "source",
      header: "Source",
      sortable: true,
      render: (role) =>
        isCustomProjectRole(role.slug) ? (
          <span className={styles.source}>
            <Icon icon={WrenchIcon} size="var(--cipher-size-icon-caption)" />
            Custom
          </span>
        ) : (
          <span className={styles.source}>
            <Icon name="server" size="var(--cipher-size-icon-caption)" />
            Platform
          </span>
        )
    }
  ];

  const rowActions: DataTableRowActions<ProjectRoleRow> = {
    inline: isCertManager
      ? []
      : [
          {
            label: "Duplicate role",
            icon: "copy",
            disabledReason: () => (canCreate ? undefined : RESTRICTED),
            onSelect: (role) => openSheet({ kind: "duplicate", source: role })
          }
        ],
    renderMenu: (role) => {
      const templateName = managedBy(role);
      const custom = isCustomProjectRole(role.slug) && !templateName;
      const roleIsDefault = isDefault(role);
      return (
        <>
          <DropdownMenuItem
            disabledReason={canEdit ? undefined : RESTRICTED}
            onSelect={() => openRole(role)}
          >
            {custom ? <Icon name="pencil" /> : <Icon name="eye" />}
            {custom ? "Edit role" : "View role"}
          </DropdownMenuItem>
          {supportsDefaultRole && !roleIsDefault && (
            <DropdownMenuItem
              disabledReason={
                isAdmin ? undefined : "Only project admins can change the default role"
              }
              onSelect={() => setDefault(role)}
            >
              <Icon name="id-card" />
              Set as default role
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabledReason={
              (templateName && templateManagedReason(templateName)) ||
              (!custom && "Built-in roles can't be deleted") ||
              (!canDelete && RESTRICTED) ||
              (roleIsDefault ? DEFAULT_REASON : undefined)
            }
            onSelect={() => setDeleting(role)}
          >
            <Icon name="trash" />
            Delete role
          </DropdownMenuItem>
        </>
      );
    }
  };

  return (
    <Stack gap="toolbar">
      <FilterBar
        editor="batched"
        label={`${accessLabel(scope.projectType, "role")} filters`}
        fields={[]}
        value={[]}
        onChange={() => undefined}
        search={
          <Input
            icon="search"
            aria-label={`Search ${accessLabel(scope.projectType, "roles").toLowerCase()}...`}
            placeholder={`Search ${accessLabel(scope.projectType, "roles").toLowerCase()}...`}
            slashShortcut
            value={list.search}
            onChange={(event) => list.setSearch(event.target.value)}
          />
        }
        actions={
          !isCertManager && (
            <Button
              variant="accent"
              icon="plus"
              disabledReason={canCreate ? undefined : RESTRICTED}
              onClick={() => openSheet({ kind: "create" })}
            >
              {`Add ${accessLabel(scope.projectType, "role").toLowerCase()}`}
            </Button>
          )
        }
      />
      <DataTable
        label={`${accessLabel(scope.projectType, "roles")}`}
        rows={list.pageRows}
        columns={columns}
        rowActions={rowActions}
        getRowId={(role) => role.id}
        rowLabel={(role) => role.name}
        loading={isPending}
        loadingRows={10}
        sort={list.sort}
        onSortChange={list.setSort}
        empty={
          roles.length ? (
            <NoResultsState onClear={() => list.setSearch("")} />
          ) : (
            <EmptyState size="sm" icon="id-badge" title="This project does not have any roles" />
          )
        }
        pagination={isPending ? undefined : list.pagination}
      />
      {sheet.key > 0 && (
        <RoleListRoleSheet
          key={sheet.key}
          projectId={projectId}
          roles={roles}
          open={sheet.open}
          mode={sheet.mode}
          onOpenChange={(open) => setSheet((current) => ({ ...current, open }))}
        />
      )}
      <UpgradeGate
        paywallKey="project.role"
        isOpen={upgrade === "rbac"}
        onOpenChange={(open) => !open && setUpgrade(undefined)}
        intent={{ ...CustomRolesUpgradeIntent, isEnterpriseFeature: false }}
        alternative={
          canOfferFolderAccess
            ? {
                title: "Only need folder-level access?",
                description:
                  "Folder access controls grant users and machine identities access to specific environments and folders without a custom role. They're included with Secrets Management Pro.",
                actionLabel: "View Pro plan",
                onSelect: () => setUpgrade("folder-access")
              }
            : undefined
        }
      />
      <UpgradeGate
        paywallKey="project.role.folder-access"
        isOpen={upgrade === "folder-access"}
        onOpenChange={(open) => !open && setUpgrade(undefined)}
        intent={FolderAccessControlsUpgradeIntent}
      />
      <AlertDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => !open && setDeleting(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText="delete">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Delete "${deleting?.name ?? `${accessLabel(scope.projectType, "role").toLowerCase()}`}"?`}</AlertDialogTitle>
            <AlertDialogDescription>
              Deletes the role and its policies. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (deleting) remove(deleting);
                setDeleting(undefined);
              }}
            >
              Delete role
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Stack>
  );
};
