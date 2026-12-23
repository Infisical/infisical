import { useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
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
import { Navigate, useNavigate, useParams } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { canManageAgentVaultAccessBundles } from "@app/helpers/agentVaultPermissions";
import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";
import { AgentVaultGrantTargetType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultAccessBundleListItem } from "@app/hooks/api/agentVault/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { useDebounce } from "@app/hooks/useDebounce";
import { useResetPageHelper } from "@app/hooks/useResetPageHelper";

import { useProjectPermission } from "../../access/permissions";
import { usePageSize } from "../../components/use-page-size";
import { useSearchPending } from "../../components/use-search-pending";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { PageLoader } from "../../shell/project-gate";
import { AccessBundleDialog, DeleteAccessBundleDialog } from "../resources/access-bundle-dialogs";
import { AgentVaultDocs, plural } from "../resources/agent-vault-utils";
import { ManageAccessSheet } from "../resources/manage-access-sheet";
import { NameAndDescription, ServiceGlyphList } from "../resources/shared";

import css from "../resources/resources.module.css";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/");
const detailRoute = v4Path(
  "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId"
);
const servicesRoute = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services");
const TABLE = "agentVaultAccessBundlesTable";
const SORTABLE = ["name", "serviceCount"] as const;
type TSortColumn = (typeof SORTABLE)[number];
const DEFAULT_SORT = {
  columnId: "name" as TSortColumn,
  direction: "asc" as const
};

const AccessBundles = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const resources = useV4Adapter("agentVaultResources");
  const navigate = useNavigate();
  const { permission } = useProjectPermission(projectId);
  const canBundles = (action: ProjectPermissionAgentVaultAccessBundleActions) =>
    permission.can(action, ProjectPermissionSub.AgentVaultAccessBundles);
  const canCreateBundles = canBundles(ProjectPermissionAgentVaultAccessBundleActions.Create);
  const canEditBundles = canBundles(ProjectPermissionAgentVaultAccessBundleActions.Edit);
  const canDeleteBundles = canBundles(ProjectPermissionAgentVaultAccessBundleActions.Delete);
  const canManageBundleMembers = canBundles(
    ProjectPermissionAgentVaultAccessBundleActions.ManageMembers
  );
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
  useAgentVaultCreateIntent(() => setCreating(true), canCreateBundles);

  const { data, isPending, isPlaceholderData } = resources.useAccessBundles(projectId, {
    search: debouncedSearch.trim() || undefined,
    orderBy: sort.columnId,
    orderDirection: sort.direction,
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const searchPending = useSearchPending(debouncedSearch, isPlaceholderData);
  const bundles = data?.accessBundles ?? [];
  const totalCount = data?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });

  const isFiltered = Boolean(debouncedSearch.trim());
  const openDetail = (bundle: { id: string }) =>
    navigate({
      to: detailRoute,
      params: { orgId, projectId, accessBundleId: bundle.id },
      search: allResourcesSearch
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
          {/* The link holds the description too, so its arrow follows the description rather than sitting between it and the name. */}
          <RowLink
            link={{
              to: detailRoute,
              params: { orgId, projectId, accessBundleId: bundle.id },
              search: allResourcesSearch
            }}
          >
            <NameAndDescription name={bundle.name} description={bundle.description} />
          </RowLink>
        </span>
      )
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
          <button
            type="button"
            className={css.countButton}
            data-row-interactive
            onClick={(event) => {
              event.stopPropagation();
              setManaging(bundle);
            }}
          >
            {plural(bundle.memberCount, "member")}
          </button>
        ) : (
          <span>{plural(bundle.memberCount, "member")}</span>
        )
    }
  ];

  const rowActions: DataTableRowActions<TAgentVaultAccessBundleListItem> | undefined =
    canEditBundles || canManageBundleMembers || canDeleteBundles
      ? {
          menuLabel: "Access bundle options",
          renderMenu: (bundle) => (
            <>
              {canEditBundles && (
                <DropdownMenuItem onSelect={() => setEditing(bundle)}>
                  <Icon name="pencil" />
                  Edit access bundle
                </DropdownMenuItem>
              )}
              {canManageBundleMembers && (
                <DropdownMenuItem onSelect={() => setManaging(bundle)}>
                  <Icon name="users" />
                  Manage access
                </DropdownMenuItem>
              )}
              {(canEditBundles || canManageBundleMembers) && canDeleteBundles && (
                <DropdownMenuSeparator />
              )}
              {canDeleteBundles && (
                <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(bundle)}>
                  <Icon name="trash" />
                  Delete access bundle
                </DropdownMenuItem>
              )}
            </>
          )
        }
      : undefined;

  let empty = (
    <EmptyState
      size="sm"
      media="bare"
      icon="package"
      title="No access bundles yet"
      description="A bundle groups the services an agent can reach in one session."
      actions={
        canCreateBundles && (
          <Button variant="outline" icon="plus" onClick={() => setCreating(true)}>
            Create access bundle
          </Button>
        )
      }
    />
  );
  if (isFiltered) empty = <NoResultsState onClear={() => setSearch("")} />;

  return (
    <TooltipProvider>
      <PageTitle title="All Access Bundles" />
      <Stack gap={24}>
        <PageHeader
          title="All access bundles"
          description="Group the services and skills an agent needs, then grant the bundle to the people and identities who use it."
          badges={
            <DocumentationLink href={AgentVaultDocs.accessBundles} subject="access bundles" />
          }
          actions={
            canCreateBundles && (
              <Button variant="accent" icon="plus" onClick={() => setCreating(true)}>
                Create access bundle
              </Button>
            )
          }
        />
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
              pending={searchPending.search}
              onClear={() => {
                setSearch("");
                setPage(1);
              }}
              clearLabel="Clear search"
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
          refreshing={searchPending.results}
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
    </TooltipProvider>
  );
};

// Access bundles are managed under All resources only. A member reaches the services and skills a bundle gives them
// from their own Services and Skills pages, so an old link to this page takes them there.
export const AgentVaultAccessBundlesPage = () => {
  const { orgId, projectId } = useParams({ from: route });
  const { permission, isPending } = useProjectPermission(projectId);
  if (isPending)
    return (
      <>
        <PageTitle title="Access Bundles" />
        <PageLoader label="Loading access bundles" />
      </>
    );
  if (!canManageAgentVaultAccessBundles(permission))
    return <Navigate replace to={servicesRoute} params={{ orgId, projectId }} />;
  return <AccessBundles key={projectId} orgId={orgId} projectId={projectId} />;
};
