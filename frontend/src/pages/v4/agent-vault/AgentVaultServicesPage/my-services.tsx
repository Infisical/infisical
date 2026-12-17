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
import {
  canManageAgentVaultGrants,
  canManageAgentVaultServices
} from "@app/helpers/agentVaultPermissions";
import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";
import {
  AgentVaultCredentialType,
  AgentVaultGrantTargetType
} from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { useDebounce } from "@app/hooks/useDebounce";

import { useProjectPermission } from "../../access/permissions";
import { toast } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import {
  CreateSessionButton,
  CreateSessionSheet
} from "../AgentVaultSessionsPage/create-session-sheet";
import { AgentVaultIntro } from "../intro";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { ConnectAppButton, useAgentVaultMcpEndpoints } from "../resources/connect-app-button";
import { ManageAccessSheet, type TManageAccessTarget } from "../resources/manage-access-sheet";
import { MyServicesTable } from "../resources/my-services-table";
import { PersonalValuesDialog } from "../resources/personal-values-dialog";
import { usePersonalOAuthSignIn } from "../resources/service-oauth";
import { ServiceSheet } from "../resources/service-sheet";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services");
// The most the list endpoint returns at once. Each group loads up to this many, and a search finds the rest.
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
  const canManageGrants = canManageAgentVaultGrants(permission);
  // The status filter, kept in requiresSetup so links that open the page on what needs setup still land filtered.
  const statusFilter = requiresSetup;
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [sheet, setSheet] = useState<{ service?: TAgentVaultService }>();
  const [settingUp, setSettingUp] = useState<TAgentVaultService>();
  const oauthSignIn = usePersonalOAuthSignIn(projectId, {
    onFailed: (message, service) =>
      toast({
        tone: "bad",
        title: `Couldn't connect your account for ${service.name}`,
        description: message
      })
  });
  // A member's own OAuth sign-in needs nothing typed, so it skips the dialog and opens the provider's window.
  const connect = (service: TAgentVaultService) => {
    if (service.credential.type === AgentVaultCredentialType.OAuth) oauthSignIn.signIn(service);
    else setSettingUp(service);
  };
  const [managing, setManaging] = useState<TManageAccessTarget>();
  const [isStartingSession, setIsStartingSession] = useState(false);
  const mcpEndpoints = useAgentVaultMcpEndpoints(projectId);
  useAgentVaultCreateIntent(() => setSheet({}), canManageServices);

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
  const notConnectedRows = [...(pending.data?.services ?? []), ...unavailable].sort(
    compareServiceNames
  );
  const readyCount = ready.data?.totalCount ?? 0;
  const pendingCount = pending.data?.totalCount ?? 0;
  const totalCount = readyCount + pendingCount;
  // Unavailable services are found only among the loaded rows, so past the cap the split is a guess.
  const isReadyTruncated = readyRows.length < readyCount;
  const counts = isReadyTruncated
    ? undefined
    : {
        connected: readyCount - unavailable.length,
        notConnected: pendingCount + unavailable.length
      };
  const isTruncated = isReadyTruncated || (pending.data?.services.length ?? 0) < pendingCount;

  // Either group missing would make the other look like the whole list.
  const loadError = (ready.error && !ready.data) || (pending.error && !pending.data);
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
          description="The services your agents can use, and whose credential each one signs in with."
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
                onChange={(event) => setSearch(event.target.value)}
              />
            }
            actions={
              !isLoading &&
              !loadError &&
              counts &&
              totalCount > 0 &&
              statusFilter === undefined && (
                <SmallText muted>{`${counts.connected} of ${totalCount} connected`}</SmallText>
              )
            }
          />
          <MyServicesTable
            connected={{
              rows: loadError || statusFilter === true ? [] : connectedRows,
              count: counts?.connected
            }}
            notConnected={{
              rows: loadError || statusFilter === false ? [] : notConnectedRows,
              count: counts?.notConnected
            }}
            grouped={statusFilter === undefined}
            canManage={canManageServices}
            marksAppAvailability={mcpEndpoints.endpoints.length > 0}
            loading={isLoading}
            empty={empty}
            persistentStatus={
              isTruncated
                ? `Showing the first ${GROUP_LIMIT} services in each group. Search to find the rest.`
                : undefined
            }
            onEdit={(service) => setSheet({ service })}
            signIn={{
              waitingServiceId: oauthSignIn.waitingServiceId,
              savingServiceId: oauthSignIn.savingServiceId,
              onCancel: oauthSignIn.cancel
            }}
            onConnect={connect}
            onManageConnection={setSettingUp}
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
        service={
          settingUp &&
          ([...connectedRows, ...notConnectedRows].find(({ id }) => id === settingUp.id) ??
            settingUp)
        }
        onOpenChange={(open) => !open && setSettingUp(undefined)}
      />
      <ManageAccessSheet
        projectId={projectId}
        target={managing}
        onOpenChange={(open) => !open && setManaging(undefined)}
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
