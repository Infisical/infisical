import { useState } from "react";
import { FilterBar, type FilterBarField } from "@infisical/cipher/patterns/filter-bar";
import { Alert } from "@infisical/cipher/ui/alert";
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
  canManageAgentVaultGrants,
  canManageAgentVaultHooks,
  canManageAgentVaultServices
} from "@app/helpers/agentVaultPermissions";
import { allResourcesSearch, isAllResourcesView } from "@app/helpers/agentVaultResourceView";
import { AgentVaultGrantTargetType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";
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
  CreateSessionSheet
} from "../AgentVaultSessionsPage/create-session-sheet";
import { AgentVaultIntro } from "../intro";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { ManageHooksDialog } from "../resources/hooks";
import { ManageAccessSheet, type TManageAccessTarget } from "../resources/manage-access-sheet";
import { PersonalValuesDialog } from "../resources/personal-values-dialog";
import { ServiceSheet } from "../resources/service-sheet";
import { ServicesTable } from "../resources/services-table";
import { ConnectAppButton, useAgentVaultMcpEndpoints } from "./connect-app-card";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services");
const TABLE = "agentVaultServicesTable";
const ORDER_BY: Record<string, "name" | "type" | "createdAt"> = {
  name: "name",
  type: "type",
  createdAt: "createdAt"
};
const FILTER_FIELDS: FilterBarField[] = [
  {
    key: "setup",
    label: "Setup",
    type: "select",
    options: [{ value: "requires-setup", label: "Requires setup" }]
  }
];
const DEFAULT_SORT = { columnId: "name", direction: "asc" as "asc" | "desc" };

const Services = ({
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
  const { requiresSetup, manageHooks } = useSearch({ from: route });
  const { permission } = useProjectPermission(projectId);
  const canManageServices = canManageAgentVaultServices(permission);
  const canManageGrants = canManageAgentVaultGrants(permission);
  const canManageHooks = canManageAgentVaultHooks(permission);
  const onlyRequiringSetup = Boolean(requiresSetup);
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [sort, setSort] = useState(DEFAULT_SORT);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize(TABLE, 20);
  const [sheet, setSheet] = useState<{ service?: TAgentVaultService }>();
  const [settingUp, setSettingUp] = useState<TAgentVaultService>();
  const [managing, setManaging] = useState<TManageAccessTarget>();
  const [isStartingSession, setIsStartingSession] = useState(false);
  useAgentVaultCreateIntent(() => setSheet({}), canManageServices);
  const mcpEndpoints = useAgentVaultMcpEndpoints(projectId);

  const setManagingHooks = (next: boolean) =>
    navigate({
      to: route,
      params: { orgId, projectId },
      search: (prev) => ({ ...prev, manageHooks: next || undefined }),
      replace: true
    });

  const setRequiringSetup = (next: boolean) => {
    navigate({
      to: route,
      params: { orgId, projectId },
      search: (prev) => ({ ...prev, requiresSetup: next || undefined }),
      replace: true
    });
    setPage(1);
  };

  const {
    data,
    isPending,
    error: loadError,
    refetch
  } = resources.useServices(projectId, {
    search: debouncedSearch.trim() || undefined,
    requiresSetup: onlyRequiringSetup || undefined,
    granted: isAll ? undefined : true,
    orderBy: ORDER_BY[sort.columnId] ?? "name",
    orderDirection: sort.direction,
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const { data: requiringSetup } = resources.useServices(
    projectId,
    { requiresSetup: true, granted: true, limit: 1 },
    { enabled: !isAll }
  );
  const services = data?.services ?? [];
  const totalCount = data?.totalCount ?? 0;
  const requiringSetupCount = requiringSetup?.totalCount ?? 0;
  const firstRequiringSetup = requiringSetup?.services[0];
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });

  const isFiltered = Boolean(debouncedSearch.trim()) || onlyRequiringSetup;
  let empty = (
    <EmptyState
      size="sm"
      media="bare"
      icon="proxy"
      title="No services granted to you"
      description="Ask an admin to grant you the services you need, directly or through an access bundle."
    />
  );
  if (canManageServices && !isAll)
    empty = (
      <EmptyState
        size="sm"
        media="bare"
        icon="proxy"
        title="No services granted to you"
        description="Services granted to you, directly or through an access bundle, show up here."
        actions={
          <Button
            variant="outline"
            onClick={() =>
              navigate({ to: route, params: { orgId, projectId }, search: allResourcesSearch })
            }
          >
            View all services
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
  else if (isFiltered)
    empty = (
      <NoResultsState
        filters={onlyRequiringSetup}
        onClear={() => {
          setSearch("");
          setRequiringSetup(false);
        }}
      />
    );
  else if (isAll)
    empty = (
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

  return (
    <TooltipProvider>
      <PageTitle title={isAll ? "All Services" : "Services"} />
      <Stack gap={24}>
        <PageHeader
          title={isAll ? "All services" : "Services"}
          description={
            isAll
              ? "Define each API, MCP server, database and SSH server once, then add it to the access bundles that need it or grant it to members directly."
              : "The services your agents can reach, granted to you directly or through access bundles."
          }
          badges={<DocumentationLink href={AgentVaultDocs.services} subject="services" />}
          actions={
            isAll ? (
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
            ) : (
              <>
                <ConnectAppButton {...mcpEndpoints} orgId={orgId} projectId={projectId} />
                <CreateSessionButton
                  orgId={orgId}
                  projectId={projectId}
                  onClick={() => setIsStartingSession(true)}
                />
              </>
            )
          }
        />
        {!isAll && <AgentVaultIntro />}
        {!isAll && requiringSetupCount > 0 && firstRequiringSetup && (
          <Alert
            tone="warn"
            actions={
              onlyRequiringSetup ? undefined : (
                <Button variant="outline" size="sm" onClick={() => setRequiringSetup(true)}>
                  View services
                </Button>
              )
            }
          >
            {`${
              requiringSetupCount === 1
                ? `${firstRequiringSetup.name} requires your personal values.`
                : `${requiringSetupCount} services require your personal values.`
            } Your sessions can't reach ${requiringSetupCount === 1 ? "it" : "them"} until you set ${requiringSetupCount === 1 ? "it" : "them"} up.`}
          </Alert>
        )}
        <FilterBar
          label="Service filters"
          editor="batched"
          searchValue={search}
          fields={FILTER_FIELDS}
          value={onlyRequiringSetup ? [{ field: "setup", values: ["requires-setup"] }] : []}
          onChange={(next) => setRequiringSetup(next.some((filter) => filter.field === "setup"))}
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
          orgId={orgId}
          projectId={projectId}
          fromAllView={isAll}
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
          onSetUp={setSettingUp}
          onManageAccess={
            canManageGrants
              ? (service) =>
                  setManaging({
                    type: AgentVaultGrantTargetType.Service,
                    id: service.id,
                    name: service.name
                  })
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
      <PersonalValuesDialog
        projectId={projectId}
        service={settingUp && (services.find(({ id }) => id === settingUp.id) ?? settingUp)}
        onOpenChange={(open) => !open && setSettingUp(undefined)}
      />
      {isAll && canManageHooks && (
        <ManageHooksDialog
          orgId={orgId}
          projectId={projectId}
          open={Boolean(manageHooks)}
          onOpenChange={setManagingHooks}
        />
      )}
      <ManageAccessSheet
        projectId={projectId}
        target={managing}
        onOpenChange={(open) => !open && setManaging(undefined)}
      />
      {!isAll && (
        <CreateSessionSheet
          orgId={orgId}
          projectId={projectId}
          open={isStartingSession}
          onOpenChange={setIsStartingSession}
        />
      )}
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
  const isAll = isAllResourcesView(selectedTab, canManageAgentVaultServices(permission));
  return (
    <Services key={`${projectId}:${isAll}`} orgId={orgId} projectId={projectId} isAll={isAll} />
  );
};
