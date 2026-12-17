import { useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { EllipsisIcon, FilterIcon, PlugIcon, TriangleAlertIcon, WebhookIcon } from "lucide-react";

import { PersonalValuesDialog } from "@app/components/agent-vault/PersonalValuesDialog";
import { ServiceSheet } from "@app/components/agent-vault/service-sheet";
import {
  compareServiceNames,
  ServiceConnection,
  serviceConnectionOf
} from "@app/components/agent-vault/serviceConnection";
import { ServicesCard, ServiceSortColumn } from "@app/components/agent-vault/ServicesCard";
import { usePersonalOAuthSignIn } from "@app/components/agent-vault/usePersonalOAuthSignIn";
import { PageTitle } from "@app/components/PageTitle";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  IconButton,
  PageHeader
} from "@app/components/v3";
import { useProject, useProjectPermission } from "@app/context";
import {
  canManageAgentVaultHooks,
  canManageAgentVaultServices
} from "@app/helpers/agentVaultPermissions";
import {
  getUserTablePreference,
  PreferenceKey,
  setUserTablePreference
} from "@app/helpers/userTablePreferences";
import { useDebounce, useResetPageHelper } from "@app/hooks";
import { AgentVaultCredentialType, useListAgentVaultServices } from "@app/hooks/api/agentVault";
import { TAgentVaultService } from "@app/hooks/api/agentVault/types";
import { ProjectType } from "@app/hooks/api/projects/types";

import { ConnectAppButton, useAgentVaultMcpEndpoints } from "./components/ConnectAppButton";
import { ManageHooksDialog } from "./components/ManageHooksDialog";
import { MyServicesCard } from "./components/MyServicesCard";

// The most the list endpoint returns at once. Each group loads up to this many, and a search finds the rest.
const GROUP_LIMIT = 100;

// In the URL, so the Access Bundles banner can open the page filtered and a reload keeps the filter.
const useRequiresSetupSearch = () => {
  const navigate = useNavigate({
    from: "/organizations/$orgId/projects/agent-vault/$projectId/services"
  });
  const { requiresSetup } = useSearch({
    from: "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/agent-vault/$projectId/_agent-vault-layout/services"
  });
  const setRequiresSetup = (next: boolean | undefined) =>
    navigate({ search: { requiresSetup: next }, replace: true });
  return { requiresSetup, setRequiresSetup };
};

// The services granted to a member, grouped by whether their sessions can use them yet.
const MyServices = () => {
  const { projectId } = useProject();
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  // The status filter, kept in requiresSetup so links that open the page on what needs setup still land filtered.
  const { requiresSetup: statusFilter, setRequiresSetup: setStatusFilter } =
    useRequiresSetupSearch();
  const [serviceToSetUp, setServiceToSetUp] = useState<TAgentVaultService | null>(null);
  const oauthSignIn = usePersonalOAuthSignIn(projectId);
  const mcpEndpoints = useAgentVaultMcpEndpoints();
  // A member's own OAuth sign-in needs nothing typed, so it skips the dialog and opens the provider's window.
  const connect = (service: TAgentVaultService) => {
    if (service.credential.type === AgentVaultCredentialType.OAuth) oauthSignIn.signIn(service);
    else setServiceToSetUp(service);
  };

  const listParams = {
    search: debouncedSearch.trim() || undefined,
    orderBy: "name",
    orderDirection: "asc",
    limit: GROUP_LIMIT
  } as const;
  const ready = useListAgentVaultServices(projectId, { ...listParams, requiresSetup: false });
  const pending = useListAgentVaultServices(projectId, { ...listParams, requiresSetup: true });

  // A shared sign-in only an admin can renew needs nothing from the member, so the server counts the service as set
  // up. Their sessions still can't use it, so it lists with the ones that aren't connected.
  const readyServices = ready.data?.services ?? [];
  const unavailable = readyServices.filter(
    (service) => serviceConnectionOf(service) === ServiceConnection.Unavailable
  );
  const connected = readyServices.filter(
    (service) => serviceConnectionOf(service) !== ServiceConnection.Unavailable
  );
  const notConnected = [...(pending.data?.services ?? []), ...unavailable].sort(
    compareServiceNames
  );
  const readyCount = ready.data?.totalCount ?? 0;
  const pendingCount = pending.data?.totalCount ?? 0;
  // Unavailable services are found only among the loaded rows, so past the cap the split is a guess.
  const isReadyTruncated = readyServices.length < readyCount;
  const isTruncated = isReadyTruncated || (pending.data?.services.length ?? 0) < pendingCount;
  const isError = (ready.isError && !ready.data) || (pending.isError && !pending.data);
  const toggleStatus = (status: boolean) =>
    setStatusFilter(statusFilter === status ? undefined : status);

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
      <PageTitle title="Services" />

      <PageHeader
        scope={ProjectType.AgentVault}
        icon={PlugIcon}
        title="Services"
        description="The services your agents can use, and whose credential each one signs in with."
      >
        <ConnectAppButton {...mcpEndpoints} />
      </PageHeader>

      <MyServicesCard
        connected={{
          services: statusFilter === true ? [] : connected,
          count: isReadyTruncated ? undefined : readyCount - unavailable.length
        }}
        notConnected={{
          services: statusFilter === false ? [] : notConnected,
          count: isReadyTruncated ? undefined : pendingCount + unavailable.length
        }}
        grouped={statusFilter === undefined}
        search={search}
        onSearchChange={setSearch}
        filters={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton
                aria-label="Filter services"
                variant={statusFilter === undefined ? "outline" : "av"}
              >
                <FilterIcon />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>Status</DropdownMenuLabel>
              <DropdownMenuCheckboxItem
                checked={statusFilter === false}
                onClick={(e) => {
                  e.preventDefault();
                  toggleStatus(false);
                }}
              >
                Connected
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={statusFilter === true}
                onClick={(e) => {
                  e.preventDefault();
                  toggleStatus(true);
                }}
              >
                Not Connected
              </DropdownMenuCheckboxItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
        isFiltered={Boolean(debouncedSearch.trim()) || statusFilter !== undefined}
        isPending={ready.isPending || pending.isPending}
        onRetryLoad={
          isError
            ? () => {
                ready.refetch();
                pending.refetch();
              }
            : undefined
        }
        footnote={
          isTruncated
            ? `Showing the first ${GROUP_LIMIT} services in each group. Search to find the rest.`
            : undefined
        }
        signIn={{
          waitingServiceId: oauthSignIn.waitingServiceId,
          savingServiceId: oauthSignIn.savingServiceId,
          onCancel: oauthSignIn.cancel
        }}
        onConnect={connect}
        onManageConnection={setServiceToSetUp}
        marksAppAvailability={mcpEndpoints.endpoints.length > 0}
      />

      <PersonalValuesDialog
        target={serviceToSetUp ? { service: serviceToSetUp } : null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setServiceToSetUp(null);
        }}
      />
    </div>
  );
};

// Every service in the project, for whoever manages services.
const AllServices = () => {
  const { projectId } = useProject();
  const { permission } = useProjectPermission();
  const canManageHooks = canManageAgentVaultHooks(permission);
  const navigate = useNavigate({
    from: "/organizations/$orgId/projects/agent-vault/$projectId/services"
  });
  const { manageHooks } = useSearch({
    from: "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/agent-vault/$projectId/_agent-vault-layout/services"
  });
  // In the URL, so the retired Hooks page can redirect here with the dialog open.
  const setManagingHooks = (next: boolean) =>
    navigate({
      search: (prev) => ({ ...prev, manageHooks: next || undefined }),
      replace: true
    });

  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [sortColumn, setSortColumn] = useState(ServiceSortColumn.Name);
  const [sortDirection, setSortDirection] = useState<"ascending" | "descending">("ascending");
  const [page, setPage] = useState(1);
  const { requiresSetup, setRequiresSetup } = useRequiresSetupSearch();
  const onlyRequiringSetup = Boolean(requiresSetup);
  const [perPage, setPerPage] = useState(() =>
    getUserTablePreference("agentVaultServicesTable", PreferenceKey.PerPage, 20)
  );

  const { data, isPending, isError, refetch } = useListAgentVaultServices(projectId, {
    search: debouncedSearch.trim() || undefined,
    requiresSetup: onlyRequiringSetup || undefined,
    orderBy: "name",
    orderDirection: sortDirection === "ascending" ? "asc" : "desc",
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const totalCount = data?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });

  const [isSheetOpen, setIsSheetOpen] = useState(false);
  const [serviceToEdit, setServiceToEdit] = useState<TAgentVaultService | null>(null);
  const [serviceToSetUp, setServiceToSetUp] = useState<TAgentVaultService | null>(null);
  const mcpEndpoints = useAgentVaultMcpEndpoints();

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
      <PageTitle title="Services" />

      <PageHeader
        scope={ProjectType.AgentVault}
        icon={PlugIcon}
        title="Services"
        description="Define each API, MCP server, database and SSH server once, then add it to the access bundles that need it."
      >
        <ConnectAppButton {...mcpEndpoints} />
        {canManageHooks && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline">
                Options
                <EllipsisIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setManagingHooks(true)}>
                <WebhookIcon />
                Manage Hooks
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </PageHeader>

      <ServicesCard
        services={data?.services ?? []}
        canManage
        marksAppAvailability={mcpEndpoints.endpoints.length > 0}
        isPending={isPending}
        onRetryLoad={isError && !data ? () => refetch() : undefined}
        onAdd={() => {
          setServiceToEdit(null);
          setIsSheetOpen(true);
        }}
        onEdit={(service) => {
          setServiceToEdit(service);
          setIsSheetOpen(true);
        }}
        onSetUp={setServiceToSetUp}
        serverPaging={{
          search,
          onSearchChange: (value) => {
            setSearch(value);
            setPage(1);
          },
          sortColumn,
          sortDirection,
          onSortChange: (column, direction) => {
            if (direction === "none") {
              setSortColumn(ServiceSortColumn.Name);
              setSortDirection("ascending");
            } else {
              setSortColumn(column);
              setSortDirection(direction);
            }
            setPage(1);
          },
          page,
          perPage,
          totalCount,
          onChangePage: setPage,
          onChangePerPage: (newPerPage) => {
            setPerPage(newPerPage);
            setPage(1);
            setUserTablePreference("agentVaultServicesTable", PreferenceKey.PerPage, newPerPage);
          },
          isFiltered: onlyRequiringSetup,
          filters: (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  aria-label="Filter services"
                  variant={onlyRequiringSetup ? "av" : "outline"}
                >
                  <FilterIcon />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuLabel>Personal Values</DropdownMenuLabel>
                <DropdownMenuCheckboxItem
                  checked={onlyRequiringSetup}
                  onClick={(e) => {
                    e.preventDefault();
                    setRequiresSetup(onlyRequiringSetup ? undefined : true);
                    setPage(1);
                  }}
                >
                  <TriangleAlertIcon className="text-warning" />
                  Requires Setup
                </DropdownMenuCheckboxItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )
        }}
      />

      <ServiceSheet isOpen={isSheetOpen} onOpenChange={setIsSheetOpen} service={serviceToEdit} />

      {canManageHooks && (
        <ManageHooksDialog isOpen={Boolean(manageHooks)} onOpenChange={setManagingHooks} />
      )}

      <PersonalValuesDialog
        target={serviceToSetUp ? { service: serviceToSetUp } : null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setServiceToSetUp(null);
        }}
      />
    </div>
  );
};

export const AgentVaultServicesPage = () => {
  const { permission } = useProjectPermission();
  return canManageAgentVaultServices(permission) ? <AllServices /> : <MyServices />;
};
