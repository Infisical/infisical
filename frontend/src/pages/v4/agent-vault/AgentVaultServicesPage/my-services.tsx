import { useState } from "react";
import { FilterBar, type FilterBarField } from "@infisical/cipher/patterns/filter-bar";
import { Button } from "@infisical/cipher/ui/button";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { SmallText } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useNavigate, useSearch } from "@tanstack/react-router";

import {
  compareServiceNames,
  ServiceConnection,
  serviceConnectionOf
} from "@app/components/agent-vault/serviceConnection";
import { PageTitle } from "@app/components/PageTitle";
import { canManageAgentVaultServices } from "@app/helpers/agentVaultPermissions";
import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { useDebounce } from "@app/hooks/useDebounce";

import { useProjectPermission } from "../../access/permissions";
import { useSearchPending } from "../../components/use-search-pending";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import {
  CreateSessionButton,
  CreateSessionSheet,
  useCanStartSession
} from "../AgentVaultSessionsPage/create-session-sheet";
import { AgentVaultIntro } from "../intro";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { ConnectAppButton, useAgentVaultMcpEndpoints } from "../resources/connect-app-button";
import { MyServicesTable, useConnectService } from "../resources/my-services-table";
import { PersonalValuesDialog } from "../resources/personal-values-dialog";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services");
// The most the list endpoint returns at once. Connected and not connected services each load up to this many, and a
// search finds the rest.
const GROUP_LIMIT = 100;
const CONNECTED = "connected";
const NOT_CONNECTED = "not-connected";
const FILTER_FIELDS: FilterBarField[] = [
  {
    key: "status",
    label: "Status",
    type: "select",
    options: [
      { value: CONNECTED, label: "Connected" },
      { value: NOT_CONNECTED, label: "Not connected" }
    ]
  }
];

export const MyServices = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const resources = useV4Adapter("agentVaultResources");
  const navigate = useNavigate();
  const { requiresSetup } = useSearch({ from: route });
  const { permission } = useProjectPermission(projectId);
  const canManageServices = canManageAgentVaultServices(permission);
  // The status filter, kept in requiresSetup so links that open the page on what needs setup still land filtered.
  const statusFilter = requiresSetup;
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const { connect, signIn, settingUp, setSettingUp } = useConnectService(projectId);
  const [isStartingSession, setIsStartingSession] = useState(false);
  const canStartSession = useCanStartSession(orgId, projectId);
  // In My Services a create link starts a session, as All Services' adds a service.
  useAgentVaultCreateIntent(() => setIsStartingSession(true), canStartSession);
  const mcpEndpoints = useAgentVaultMcpEndpoints(projectId);

  const setStatusFilter = (next: boolean | undefined) =>
    navigate({
      to: route,
      params: { orgId, projectId },
      search: (prev) => ({ ...prev, requiresSetup: next }),
      replace: true
    });

  const listParams = {
    search: debouncedSearch.trim() || undefined,
    granted: true,
    orderBy: "name",
    orderDirection: "asc",
    limit: GROUP_LIMIT
  } as const;
  const ready = resources.useServices(projectId, { ...listParams, requiresSetup: false });
  const pending = resources.useServices(projectId, { ...listParams, requiresSetup: true });
  const searchPending = useSearchPending(
    debouncedSearch,
    ready.isPlaceholderData || pending.isPlaceholderData
  );
  // Unfiltered, so a search doesn't change which action the page leads with.
  const { data: requiringSetup } = resources.useServices(projectId, {
    requiresSetup: true,
    granted: true,
    limit: 1
  });

  // A shared sign-in only an admin can renew needs nothing from the caller, so the server counts the service as set
  // up. Their sessions still can't use it, so it lists with the ones that aren't connected.
  const readyRows = ready.data?.services ?? [];
  const unavailable = readyRows.filter(
    (service) => serviceConnectionOf(service) === ServiceConnection.Unavailable
  );
  const connectedRows = readyRows.filter(
    (service) => serviceConnectionOf(service) !== ServiceConnection.Unavailable
  );
  const notConnectedRows = [...(pending.data?.services ?? []), ...unavailable];
  const readyCount = ready.data?.totalCount ?? 0;
  const pendingCount = pending.data?.totalCount ?? 0;
  const totalCount = readyCount + pendingCount;
  // Unavailable services are found only among the loaded rows, so past the cap the split is a guess.
  const isReadyTruncated = readyRows.length < readyCount;
  const connectedCount = isReadyTruncated ? undefined : readyCount - unavailable.length;
  const isTruncated = isReadyTruncated || (pending.data?.services.length ?? 0) < pendingCount;

  // Either list missing would make the other look like every service.
  const loadError = (ready.error && !ready.data) || (pending.error && !pending.data);
  const services = loadError
    ? []
    : [
        ...(statusFilter === true ? [] : connectedRows),
        ...(statusFilter === false ? [] : notConnectedRows)
      ].sort(compareServiceNames);
  const isLoading = ready.isPending || pending.isPending;
  const isFiltered = Boolean(debouncedSearch.trim()) || statusFilter !== undefined;

  let empty = (
    <EmptyState
      size="sm"
      media="bare"
      icon="proxy"
      title="No services granted to you"
      description="Ask an admin to grant you the services you need, directly or through an access bundle."
    />
  );
  if (canManageServices)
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
  if (loadError)
    empty = (
      <EmptyState
        ghost={false}
        size="sm"
        media="bare"
        icon="alert"
        title="Couldn't load services"
        actions={
          <Button
            variant="outline"
            onClick={() => {
              ready.refetch?.();
              pending.refetch?.();
            }}
          >
            Try again
          </Button>
        }
      />
    );
  else if (isFiltered)
    empty = (
      <NoResultsState
        filters={statusFilter !== undefined}
        onClear={() => {
          setSearch("");
          setStatusFilter(undefined);
        }}
      />
    );

  return (
    <TooltipProvider>
      <PageTitle title="Services" />
      <Stack gap={24}>
        <PageHeader
          title="Services"
          description="The services your agents can use."
          badges={<DocumentationLink href={AgentVaultDocs.services} subject="services" />}
          actions={
            <>
              <ConnectAppButton {...mcpEndpoints} orgId={orgId} projectId={projectId} />
              <CreateSessionButton
                orgId={orgId}
                projectId={projectId}
                variant={requiringSetup?.totalCount ? "outline" : "accent"}
                onClick={() => setIsStartingSession(true)}
              />
            </>
          }
        />
        <AgentVaultIntro />
        <Stack gap={12}>
          <FilterBar
            label="Service filters"
            editor="batched"
            searchValue={search}
            fields={FILTER_FIELDS}
            value={
              statusFilter === undefined
                ? []
                : [{ field: "status", values: [statusFilter ? NOT_CONNECTED : CONNECTED] }]
            }
            onChange={(next) => {
              const status = next.find((filter) => filter.field === "status")?.values[0];
              setStatusFilter(status === undefined ? undefined : status === NOT_CONNECTED);
            }}
            search={
              <Input
                icon="search"
                aria-label="Search services"
                placeholder="Search services..."
                slashShortcut
                maxLength={255}
                value={search}
                pending={searchPending.search}
                onClear={() => setSearch("")}
                clearLabel="Clear search"
                onChange={(event) => setSearch(event.target.value)}
              />
            }
            actions={
              !isLoading &&
              !loadError &&
              connectedCount !== undefined &&
              totalCount > 0 &&
              statusFilter === undefined && (
                <SmallText muted>{`${connectedCount} of ${totalCount} connected`}</SmallText>
              )
            }
          />
          <MyServicesTable
            services={services}
            canManage={canManageServices}
            marksAppAvailability={mcpEndpoints.endpoints.length > 0}
            loading={isLoading}
            refreshing={searchPending.results}
            empty={empty}
            persistentStatus={
              isTruncated ? "Not every service is shown. Search to find the rest." : undefined
            }
            signIn={signIn}
            onConnect={connect}
            onManageConnection={setSettingUp}
          />
        </Stack>
      </Stack>
      <PersonalValuesDialog
        projectId={projectId}
        service={
          settingUp &&
          ([...connectedRows, ...notConnectedRows].find(({ id }) => id === settingUp.id) ??
            settingUp)
        }
        onOpenChange={(open) => !open && setSettingUp(undefined)}
      />
      <CreateSessionSheet
        orgId={orgId}
        projectId={projectId}
        open={isStartingSession}
        onOpenChange={setIsStartingSession}
      />
    </TooltipProvider>
  );
};
