import { useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { EllipsisIcon, FilterIcon, PlugIcon, TriangleAlertIcon, WebhookIcon } from "lucide-react";

import { PersonalValuesDialog } from "@app/components/agent-vault/PersonalValuesDialog";
import { ServiceSheet } from "@app/components/agent-vault/service-sheet";
import { ServicesCard, ServiceSortColumn } from "@app/components/agent-vault/ServicesCard";
import { PageTitle } from "@app/components/PageTitle";
import {
  Alert,
  AlertAction,
  AlertDescription,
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
import {
  useListAgentVaultServices,
  useListGrantedAgentVaultServicesRequiringSetup
} from "@app/hooks/api/agentVault";
import { TAgentVaultService } from "@app/hooks/api/agentVault/types";
import { ProjectType } from "@app/hooks/api/projects/types";

import { ConnectAppButton, useAgentVaultMcpEndpoints } from "./components/ConnectAppButton";
import { ManageHooksDialog } from "./components/ManageHooksDialog";

const ORDER_BY: Record<ServiceSortColumn, "name" | "type" | "createdAt"> = {
  [ServiceSortColumn.Name]: "name",
  [ServiceSortColumn.Type]: "type",
  // Target isn't sortable on this page, so it never reaches the server.
  [ServiceSortColumn.Target]: "name",
  [ServiceSortColumn.Created]: "createdAt"
};

export const AgentVaultServicesPage = () => {
  const { projectId } = useProject();
  const { permission } = useProjectPermission();
  const canManageServices = canManageAgentVaultServices(permission);
  const canManageHooks = canManageAgentVaultHooks(permission);

  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [sortColumn, setSortColumn] = useState(ServiceSortColumn.Name);
  const [sortDirection, setSortDirection] = useState<"ascending" | "descending">("ascending");
  const [page, setPage] = useState(1);
  // In the URL, so the Access Bundles banner can open the page filtered and a reload keeps the filter.
  const navigate = useNavigate({
    from: "/organizations/$orgId/projects/agent-vault/$projectId/services"
  });
  const { requiresSetup, manageHooks } = useSearch({
    from: "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects/agent-vault/$projectId/_agent-vault-layout/services"
  });
  const onlyRequiringSetup = Boolean(requiresSetup);
  const toggleRequiringSetup = () => {
    navigate({
      search: { requiresSetup: !onlyRequiringSetup || undefined },
      replace: true
    });
    setPage(1);
  };
  const [perPage, setPerPage] = useState(() =>
    getUserTablePreference("agentVaultServicesTable", PreferenceKey.PerPage, 20)
  );
  // In the URL, so the retired Hooks page can redirect here with the dialog open.
  const setManagingHooks = (next: boolean) =>
    navigate({
      search: (prev) => ({ ...prev, manageHooks: next || undefined }),
      replace: true
    });

  const { data, isPending, isError, refetch } = useListAgentVaultServices(projectId, {
    search: debouncedSearch.trim() || undefined,
    requiresSetup: onlyRequiringSetup || undefined,
    orderBy: ORDER_BY[sortColumn],
    orderDirection: sortDirection === "ascending" ? "asc" : "desc",
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const totalCount = data?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });

  // Counted over the bundles granted to the caller, the same count the sidebar shows.
  const { data: requiringSetup } = useListGrantedAgentVaultServicesRequiringSetup(projectId);
  const requiringSetupCount = requiringSetup?.totalCount ?? 0;
  const firstRequiringSetup = requiringSetup?.services[0];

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
        description={
          canManageServices
            ? "Define each API, MCP server, database and SSH server once, then add it to the access bundles that need it."
            : "The services your access bundles give you, and the personal values each one needs from you."
        }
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

      {requiringSetupCount > 0 && firstRequiringSetup && (
        <Alert variant="warning" className="mb-6">
          <TriangleAlertIcon />
          <AlertDescription>
            <p>
              {requiringSetupCount === 1
                ? `${firstRequiringSetup.name} requires your personal values.`
                : `${requiringSetupCount} services require your personal values.`}{" "}
              Your sessions can&apos;t reach {requiringSetupCount === 1 ? "it" : "them"} until you
              set {requiringSetupCount === 1 ? "it" : "them"} up.
            </p>
            {!onlyRequiringSetup && (
              <AlertAction>
                <Button variant="outline" size="sm" onClick={toggleRequiringSetup}>
                  View Services
                </Button>
              </AlertAction>
            )}
          </AlertDescription>
        </Alert>
      )}

      <ServicesCard
        services={data?.services ?? []}
        canManage={canManageServices}
        marksAppAvailability={mcpEndpoints.endpoints.length > 0}
        isPending={isPending}
        onRetryLoad={isError && !data ? () => refetch() : undefined}
        emptyDescription={
          canManageServices
            ? undefined
            : "No access bundle granted to you holds a service yet. Ask an admin to grant you one."
        }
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
                    toggleRequiringSetup();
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

      {canManageServices && (
        <ServiceSheet isOpen={isSheetOpen} onOpenChange={setIsSheetOpen} service={serviceToEdit} />
      )}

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
