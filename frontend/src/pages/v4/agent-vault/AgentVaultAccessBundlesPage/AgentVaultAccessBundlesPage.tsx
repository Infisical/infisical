import { useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowAction,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { canManageAgentVaultAccessBundles } from "@app/helpers/agentVaultPermissions";
import { allResourcesSearch, isAllResourcesView } from "@app/helpers/agentVaultResourceView";
import { AgentVaultGrantTargetType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultAccessBundleListItem } from "@app/hooks/api/agentVault/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { useDebounce } from "@app/hooks/useDebounce";
import { useResetPageHelper } from "@app/hooks/useResetPageHelper";

import { useProjectPermission } from "../../access/permissions";
import { usePageSize } from "../../components/use-page-size";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { PageLoader } from "../../shell/project-gate";
import {
  CreateSessionButton,
  CreateSessionSheet,
  type TSessionAccessBundle
} from "../AgentVaultSessionsPage/create-session-sheet";
import { AccessBundleDialog, DeleteAccessBundleDialog } from "../resources/access-bundle-dialogs";
import { AgentVaultDocs, nameList, plural } from "../resources/agent-vault-utils";
import { ManageAccessSheet } from "../resources/manage-access-sheet";
import { DateCell, descriptionLine, ServiceGlyphList } from "../resources/shared";

import css from "../resources/resources.module.css";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/");
const listRoute = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/access-bundles");
const detailRoute = v4Path(
  "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId"
);
const servicesRoute = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services");
const TABLE = "agentVaultAccessBundlesTable";
const SORTABLE = ["name", "serviceCount", "createdAt"] as const;
type TSortColumn = (typeof SORTABLE)[number];
const DEFAULT_SORT = {
  columnId: "createdAt" as TSortColumn,
  direction: "desc" as const
};

const AccessBundles = ({
  orgId,
  projectId,
  isAll
}: {
  orgId: string;
  projectId: string;
  isAll: boolean;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const navigate = useNavigate();
  const { permission } = useProjectPermission(projectId);
  const canManageBundles = canManageAgentVaultAccessBundles(permission);
  const detailSearch = isAll ? allResourcesSearch : undefined;
  const canBundles = (action: ProjectPermissionAgentVaultAccessBundleActions) =>
    permission.can(action, ProjectPermissionSub.AgentVaultAccessBundles);
  // Changing a bundle belongs to the All view. The caller's own view is for using the bundles granted to them.
  const canCreateBundles =
    isAll && canBundles(ProjectPermissionAgentVaultAccessBundleActions.Create);
  const canEditBundles = isAll && canBundles(ProjectPermissionAgentVaultAccessBundleActions.Edit);
  const canDeleteBundles =
    isAll && canBundles(ProjectPermissionAgentVaultAccessBundleActions.Delete);
  const canManageBundleMembers =
    isAll && canBundles(ProjectPermissionAgentVaultAccessBundleActions.ManageMembers);
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [sort, setSort] = useState<{
    columnId: TSortColumn;
    direction: "asc" | "desc";
  }>(DEFAULT_SORT);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize(TABLE, 20);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<TAgentVaultAccessBundleListItem>();
  const [deleting, setDeleting] = useState<TAgentVaultAccessBundleListItem>();
  const [managing, setManaging] = useState<TAgentVaultAccessBundleListItem>();
  const [startingSession, setStartingSession] = useState<{ accessBundle?: TSessionAccessBundle }>();
  useAgentVaultCreateIntent(() => setCreating(true), canCreateBundles);

  const { data, isPending } = resources.useAccessBundles(projectId, {
    search: debouncedSearch.trim() || undefined,
    granted: isAll ? undefined : true,
    orderBy: sort.columnId,
    orderDirection: sort.direction,
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const { data: requiringSetup } = resources.useAccessBundles(
    projectId,
    { requiresSetup: true, granted: true, limit: 100 },
    { enabled: !isAll }
  );
  const bundles = data?.accessBundles ?? [];
  const totalCount = data?.totalCount ?? 0;
  const needingSetup = requiringSetup?.accessBundles ?? [];
  const needingSetupCount = requiringSetup?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });

  const isFiltered = Boolean(debouncedSearch.trim());
  const openDetail = (bundle: { id: string }) =>
    navigate({
      to: detailRoute,
      params: { orgId, projectId, accessBundleId: bundle.id },
      search: detailSearch
    });

  const columns: DataTableColumn<TAgentVaultAccessBundleListItem>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      sortable: true,
      grow: true,
      minWidth: 240,
      text: (bundle) => bundle.name,
      render: (bundle) => (
        <span className={css.linkWrap}>
          <RowLink
            link={{
              to: detailRoute,
              params: { orgId, projectId, accessBundleId: bundle.id },
              search: detailSearch
            }}
          >
            {bundle.name}
          </RowLink>
        </span>
      ),
      secondary: (bundle) => descriptionLine(bundle.description)
    },
    {
      id: "serviceCount",
      header: "Services",
      sortable: true,
      width: 128,
      render: (bundle) => (
        <ServiceGlyphList
          label={`Services in ${bundle.name}`}
          services={[
            ...bundle.hostPatterns.map((hostPattern) => ({
              key: `host:${hostPattern}`,
              name: hostPattern,
              hostPattern
            })),
            ...bundle.nativeServices.map((service) => ({
              key: `native:${service.name}`,
              name: service.name,
              type: service.type
            }))
          ]}
        />
      )
    },
    {
      id: "members",
      header: "Members",
      width: 128,
      render: (bundle) =>
        canManageBundleMembers ? (
          <Button
            variant="link"
            underline="always"
            onClick={(event) => {
              event.stopPropagation();
              setManaging(bundle);
            }}
          >
            {plural(bundle.memberCount, "member")}
          </Button>
        ) : (
          <span>{plural(bundle.memberCount, "member")}</span>
        )
    },
    {
      id: "createdAt",
      header: "Created",
      sortable: true,
      width: 128,
      render: (bundle) => <DateCell value={bundle.createdAt} />
    },
    // The caller's own setup, so only their own view shows it.
    ...(isAll
      ? []
      : [
          {
            id: "setup",
            header: "Setup",
            hideHeader: true,
            width: 144,
            render: (bundle: TAgentVaultAccessBundleListItem) =>
              bundle.servicesRequiringSetup.length > 0 ? (
                <Badge
                  reason={`Your personal values are missing for ${nameList(bundle.servicesRequiringSetup.map((service) => service.name))}.`}
                  tone="warn"
                  icon="alert"
                >
                  Requires setup
                </Badge>
              ) : (
                false
              )
          }
        ])
  ];

  const hasMenu = canManageBundleMembers || canDeleteBundles;
  const startSessionAction: DataTableRowAction<TAgentVaultAccessBundleListItem> = {
    label: "Create session",
    icon: "id-card",
    onSelect: (bundle) => setStartingSession({ accessBundle: bundle })
  };
  const editAction: DataTableRowAction<TAgentVaultAccessBundleListItem> = {
    label: "Edit access bundle",
    icon: "pencil",
    onSelect: setEditing
  };
  let inlineActions: DataTableRowActions<TAgentVaultAccessBundleListItem>["inline"];
  if (!isAll) inlineActions = [startSessionAction];
  else if (canEditBundles) inlineActions = [editAction];
  const rowActions: DataTableRowActions<TAgentVaultAccessBundleListItem> | undefined =
    inlineActions || hasMenu
      ? {
          menuLabel: "Access bundle options",
          inline: inlineActions,
          renderMenu: hasMenu
            ? (bundle) => (
                <>
                  {canManageBundleMembers && (
                    <DropdownMenuItem onSelect={() => setManaging(bundle)}>
                      <Icon name="users" />
                      Manage access
                    </DropdownMenuItem>
                  )}
                  {canManageBundleMembers && canDeleteBundles && <DropdownMenuSeparator />}
                  {canDeleteBundles && (
                    <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(bundle)}>
                      <Icon name="trash" />
                      Delete access bundle
                    </DropdownMenuItem>
                  )}
                </>
              )
            : undefined
        }
      : undefined;

  let empty = (
    <EmptyState
      size="sm"
      media="bare"
      icon="package"
      title="No access bundles granted to you"
      description="Ask an admin to grant you an access bundle."
    />
  );
  if (isFiltered) empty = <NoResultsState onClear={() => setSearch("")} />;
  else if (canManageBundles && !isAll)
    empty = (
      <EmptyState
        size="sm"
        media="bare"
        icon="package"
        title="No access bundles granted to you"
        description="Access bundles granted to you, directly or through a group, show up here."
        actions={
          <Button
            variant="outline"
            onClick={() =>
              navigate({ to: listRoute, params: { orgId, projectId }, search: allResourcesSearch })
            }
          >
            View all access bundles
          </Button>
        }
      />
    );
  else if (isAll && canCreateBundles)
    empty = (
      <EmptyState
        size="sm"
        media="bare"
        icon="package"
        title="No access bundles yet"
        description="A bundle groups the services an agent can reach in one session."
        actions={
          <Button variant="outline" icon="plus" onClick={() => setCreating(true)}>
            Create access bundle
          </Button>
        }
      />
    );

  return (
    <TooltipProvider>
      <PageTitle title={isAll ? "All Access Bundles" : "Access Bundles"} />
      <Stack gap={24}>
        <PageHeader
          title={isAll ? "All access bundles" : "Access bundles"}
          description={
            isAll
              ? "Group the services and skills an agent needs, then grant the bundle to the people and identities who use it."
              : "The access bundles granted to you. Start a session from one to give an agent its services."
          }
          badges={
            <DocumentationLink href={AgentVaultDocs.accessBundles} subject="access bundles" />
          }
          actions={
            isAll ? (
              canCreateBundles && (
                <Button variant="accent" icon="plus" onClick={() => setCreating(true)}>
                  Create access bundle
                </Button>
              )
            ) : (
              <CreateSessionButton
                orgId={orgId}
                projectId={projectId}
                onClick={() => setStartingSession({})}
              />
            )
          }
        />
        {!isAll && needingSetup.length > 0 && (
          <Alert
            tone="warn"
            actions={
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  navigate({
                    to: servicesRoute,
                    params: { orgId, projectId },
                    search: { requiresSetup: true }
                  })
                }
              >
                Set up on services
              </Button>
            }
          >
            {`${
              needingSetupCount === 1
                ? `${needingSetup[0].name} has services that require your personal values.`
                : `${needingSetupCount} access bundles have services that require your personal values.`
            } Sessions can't reach those services until you set them up.`}
          </Alert>
        )}
        <FilterBar
          label="Access bundle filters"
          searchValue={search}
          search={
            <Input
              icon="search"
              aria-label="Search access bundles"
              placeholder="Search access bundles..."
              slashShortcut
              maxLength={255}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
            />
          }
        />
        <DataTable
          label="Access bundles"
          rows={bundles}
          columns={columns}
          loading={isPending}
          getRowId={(bundle) => bundle.id}
          rowLabel={(bundle) => bundle.name}
          rowActions={rowActions}
          sort={sort}
          onSortChange={(next) => {
            setSort(
              SORTABLE.includes(next.columnId as TSortColumn)
                ? {
                    columnId: next.columnId as TSortColumn,
                    direction: next.direction
                  }
                : DEFAULT_SORT
            );
            setPage(1);
          }}
          empty={empty}
          pagination={
            totalCount > 0 ? (
              <Pagination
                label="Access bundle pages"
                variant="compact"
                page={page}
                onPageChange={setPage}
                total={totalCount}
                pageSize={perPage}
                pageSizeOptions={[10, 20, 50, 100]}
                onPageSizeChange={(next) => {
                  setPerPage(next);
                  setPage(1);
                }}
              />
            ) : undefined
          }
        />
      </Stack>
      {creating && (
        <AccessBundleDialog
          projectId={projectId}
          onOpenChange={setCreating}
          onCreated={openDetail}
        />
      )}
      {editing && (
        <AccessBundleDialog
          key={editing.id}
          projectId={projectId}
          accessBundle={editing}
          onOpenChange={(open) => !open && setEditing(undefined)}
        />
      )}
      <DeleteAccessBundleDialog
        projectId={projectId}
        accessBundle={deleting}
        onOpenChange={(open) => !open && setDeleting(undefined)}
      />
      <ManageAccessSheet
        projectId={projectId}
        target={
          managing && {
            type: AgentVaultGrantTargetType.AccessBundle,
            id: managing.id,
            name: managing.name
          }
        }
        onOpenChange={(open) => !open && setManaging(undefined)}
      />
      {!isAll && (
        <CreateSessionSheet
          orgId={orgId}
          projectId={projectId}
          open={Boolean(startingSession)}
          accessBundle={startingSession?.accessBundle}
          onOpenChange={(open) => !open && setStartingSession(undefined)}
        />
      )}
    </TooltipProvider>
  );
};

// Which view a link opens depends on the caller's permissions, so the page waits for them rather than showing one view
// and then the other. Each view starts with its own search, sort and page.
export const AgentVaultAccessBundlesPage = () => {
  const { orgId, projectId } = useParams({ from: route });
  const { selectedTab } = useSearch({ from: route });
  const { permission, isPending } = useProjectPermission(projectId);
  if (isPending)
    return (
      <>
        <PageTitle title="Access Bundles" />
        <PageLoader label="Loading access bundles" />
      </>
    );
  const isAll = isAllResourcesView(selectedTab, canManageAgentVaultAccessBundles(permission));
  return (
    <AccessBundles
      key={`${projectId}:${isAll}`}
      orgId={orgId}
      projectId={projectId}
      isAll={isAll}
    />
  );
};
