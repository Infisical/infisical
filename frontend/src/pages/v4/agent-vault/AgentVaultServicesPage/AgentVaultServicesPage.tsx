import { useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
import { Button } from "@infisical/cipher/ui/button";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  canManageAgentVaultGrants,
  canManageAgentVaultHooks,
  canManageAgentVaultServices
} from "@app/helpers/agentVaultPermissions";
import { isAllResourcesView } from "@app/helpers/agentVaultResourceView";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { useDebounce } from "@app/hooks/useDebounce";
import { useResetPageHelper } from "@app/hooks/useResetPageHelper";

import { useProjectPermission } from "../../access/permissions";
import { usePageSize } from "../../components/use-page-size";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { PageLoader } from "../../shell/project-gate";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { useAgentVaultMcpEndpoints } from "../resources/connect-app-button";
import { ManageHooksDialog } from "../resources/hooks";
import { PersonalValuesDialog } from "../resources/personal-values-dialog";
import { ServiceDetailsSheet, ServiceDetailsTab } from "../resources/service-details-sheet";
import { ServiceSheet } from "../resources/service-sheet";
import { ServicesTable } from "../resources/services-table";
import { MyServices } from "./my-services";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services");
const TABLE = "agentVaultServicesTable";
const ORDER_BY: Record<string, "name"> = { name: "name" };
const DEFAULT_SORT = { columnId: "name", direction: "asc" as "asc" | "desc" };

// Every service in the project, for whoever manages services. Each member's own list is MyServices.
const AllServices = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const resources = useV4Adapter("agentVaultResources");
  const navigate = useNavigate();
  const { manageHooks } = useSearch({ from: route });
  const { permission } = useProjectPermission(projectId);
  const canManageServices = canManageAgentVaultServices(permission);
  const canManageGrants = canManageAgentVaultGrants(permission);
  const canManageHooks = canManageAgentVaultHooks(permission);
  const canEditBundles = permission.can(
    ProjectPermissionAgentVaultAccessBundleActions.Edit,
    ProjectPermissionSub.AgentVaultAccessBundles
  );
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [sort, setSort] = useState(DEFAULT_SORT);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize(TABLE, 20);
  const [sheet, setSheet] = useState<{ service?: TAgentVaultService }>();
  const [opened, setOpened] = useState<{ id: string; tab?: ServiceDetailsTab }>();
  const [settingUp, setSettingUp] = useState<TAgentVaultService>();
  useAgentVaultCreateIntent(() => setSheet({}), canManageServices);
  const mcpEndpoints = useAgentVaultMcpEndpoints(projectId);

  const setManagingHooks = (next: boolean) =>
    navigate({
      to: route,
      params: { orgId, projectId },
      search: (prev) => ({ ...prev, manageHooks: next || undefined }),
      replace: true
    });

  const {
    data,
    isPending,
    error: loadError,
    refetch
  } = resources.useServices(projectId, {
    search: debouncedSearch.trim() || undefined,
    orderBy: ORDER_BY[sort.columnId] ?? "name",
    orderDirection: sort.direction,
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const services = data?.services ?? [];
  const totalCount = data?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });

  const isFiltered = Boolean(debouncedSearch.trim());
  let empty = (
    <EmptyState
      size="sm"
      media="bare"
      icon="proxy"
      title="No services yet"
      description="Add a service for each API, MCP server, database or SSH server agents need."
      actions={
        <Button variant="outline" icon="plus" onClick={() => setSheet({})}>
          Add service
        </Button>
      }
    />
  );
  if (loadError && !data)
    empty = (
      <EmptyState
        ghost={false}
        size="sm"
        media="bare"
        icon="alert"
        title="Couldn't load services"
        actions={
          refetch ? (
            <Button variant="outline" onClick={() => refetch()}>
              Try again
            </Button>
          ) : undefined
        }
      />
    );
  else if (isFiltered) empty = <NoResultsState onClear={() => setSearch("")} />;

  return (
    <TooltipProvider>
      <PageTitle title="All Services" />
      <Stack gap={24}>
        <PageHeader
          title="All services"
          description="Define each API, MCP server, database and SSH server once, then add it to the access bundles that need it or grant it to members directly."
          badges={<DocumentationLink href={AgentVaultDocs.services} subject="services" />}
          actions={
            <Inline gap={8} wrap={false}>
              <Button variant="accent" icon="plus" onClick={() => setSheet({})}>
                Add service
              </Button>
              {canManageHooks && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" iconRight="more">
                      Options
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => setManagingHooks(true)}>
                      <Icon name="webhook" />
                      Manage hooks
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </Inline>
          }
        />
        <FilterBar
          label="Service filters"
          searchValue={search}
          search={
            <Input
              icon="search"
              aria-label="Search services"
              placeholder="Search services..."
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
        <ServicesTable
          projectId={projectId}
          services={services}
          canManage={canManageServices}
          marksAppAvailability={mcpEndpoints.endpoints.length > 0}
          loading={isPending}
          sort={sort}
          onSortChange={(next) => {
            setSort(next.columnId in ORDER_BY ? next : DEFAULT_SORT);
            setPage(1);
          }}
          empty={empty}
          pagination={
            totalCount > 0 ? (
              <Pagination
                label="Service pages"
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
          onEdit={(service) => setSheet({ service })}
          // Their own Services page lists only what they were granted, so services an admin reaches through their
          // role alone are set up from here.
          onSetUp={setSettingUp}
          onOpen={(service) => setOpened({ id: service.id })}
          onManageAccess={
            canManageGrants
              ? (service) => setOpened({ id: service.id, tab: ServiceDetailsTab.DirectAccess })
              : undefined
          }
        />
      </Stack>
      {canManageServices && sheet && (
        <ServiceSheet
          key={sheet.service?.id ?? "new"}
          projectId={projectId}
          service={sheet.service}
          onOpenChange={(open) => !open && setSheet(undefined)}
        />
      )}
      <ServiceDetailsSheet
        key={opened ? `${opened.id}:${opened.tab ?? ""}` : "closed"}
        orgId={orgId}
        projectId={projectId}
        service={opened && services.find(({ id }) => id === opened.id)}
        tab={opened?.tab}
        canEdit={canManageServices}
        canManageGrants={canManageGrants}
        canEditBundles={canEditBundles}
        onEdit={(service) => {
          setOpened(undefined);
          setSheet({ service });
        }}
        onOpenChange={(open) => !open && setOpened(undefined)}
      />
      {canManageHooks && (
        <ManageHooksDialog
          orgId={orgId}
          projectId={projectId}
          open={Boolean(manageHooks)}
          onOpenChange={setManagingHooks}
        />
      )}
      <PersonalValuesDialog
        projectId={projectId}
        service={settingUp && (services.find(({ id }) => id === settingUp.id) ?? settingUp)}
        onOpenChange={(open) => !open && setSettingUp(undefined)}
      />
    </TooltipProvider>
  );
};

// Which view a link opens depends on the caller's permissions, so the page waits for them rather than showing one view
// and then the other. Each view starts with its own search, sort and page.
export const AgentVaultServicesPage = () => {
  const { orgId, projectId } = useParams({ from: route });
  const { selectedTab } = useSearch({ from: route });
  const { permission, isPending } = useProjectPermission(projectId);
  if (isPending)
    return (
      <>
        <PageTitle title="Services" />
        <PageLoader label="Loading services" />
      </>
    );
  if (isAllResourcesView(selectedTab, canManageAgentVaultServices(permission)))
    return <AllServices key={`${projectId}:all`} orgId={orgId} projectId={projectId} />;
  return <MyServices key={`${projectId}:mine`} orgId={orgId} projectId={projectId} />;
};
