import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowLink } from "@infisical/cipher/ui/row-link";

import { CertificateDiscoveryUpgradeIntent } from "@app/components/license/UpgradeGate/upgrade-intents";
import { ProjectPermissionPkiDiscoveryActions } from "@app/context/ProjectPermissionContext/types";
import {
  PkiDiscoveryType,
  type TPkiDiscovery,
  WindowsCertificateStoreLabels
} from "@app/hooks/api/pkiDiscovery/types";
import { useDebounce } from "@app/hooks/useDebounce";

import { useOrgId } from "../../access/permissions";
import { failed } from "../../access/toast";
import { RESTRICTED } from "../../access/ui";
import { listState } from "../../components/load-failed";
import { usePageSize } from "../../components/use-page-size";
import { useSearchPending } from "../../components/use-search-pending";
import { useV4Adapter } from "../../data/adapters";
import { useUpgradeGate } from "../../license";
import { orgHref, useGo } from "../../links";
import {
  BadgeList,
  DeleteDiscoveryDialog,
  DiscoveryStatusBadge,
  DiscoveryTypeLabel,
  parsePorts,
  timestamp,
  useDiscoveryAccess
} from "./discovery-shared";
import { DiscoveryJobSheet } from "./job-sheet";
import { useRunScanBlockedReason } from "./scan-cooldown";
import { useClampedPage } from "./use-clamped-page";

const scopeItems = (discovery: TPkiDiscovery) => {
  if (discovery.discoveryType === PkiDiscoveryType.AwsAcm)
    return discovery.targetConfig.regions ?? [];
  if (discovery.discoveryType === PkiDiscoveryType.Kubernetes) {
    const namespaces = discovery.targetConfig.namespaces ?? [];
    return namespaces.length ? namespaces : ["All namespaces"];
  }
  if (discovery.discoveryType === PkiDiscoveryType.WindowsServer)
    return (discovery.targetConfig.certificateStores ?? []).map(
      (store) => WindowsCertificateStoreLabels[store] ?? store
    );
  if (discovery.discoveryType === PkiDiscoveryType.LinuxServer)
    return discovery.targetConfig.searchFolderPaths ?? [];
  const ports = parsePorts(discovery.targetConfig.ports);
  return ports.length ? ports : ["443"];
};

const targetItems = (discovery: TPkiDiscovery) => {
  if (discovery.discoveryType !== PkiDiscoveryType.Network)
    return (discovery.connections ?? []).map((connection) => connection.name);
  return [...(discovery.targetConfig.domains ?? []), ...(discovery.targetConfig.ipRanges ?? [])];
};

export const JobsTab = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const go = useGo();
  const adapter = useV4Adapter("pkiDiscovery");
  const access = useDiscoveryAccess(projectId);
  const subscription = adapter.useSubscription(useOrgId());
  // A plan that failed to load opens the form: creating a job checks the plan on the server.
  const isPlanLoading = !subscription.data && !subscription.error;
  const lacksDiscovery = Boolean(subscription.data && !subscription.data.pkiDiscovery);
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const triggerScan = adapter.useTriggerScan();
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search, 300);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize, showPagination] = usePageSize("pkiDiscoveryJobsTable", 25);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<TPkiDiscovery>();
  const [deleting, setDeleting] = useState<TPkiDiscovery>();
  const discoveries = adapter.useDiscoveries({
    projectId,
    offset: (page - 1) * pageSize,
    limit: pageSize,
    search: debouncedSearch || undefined
  });
  const searchPending = useSearchPending(debouncedSearch, discoveries.isPlaceholderData);
  const rows = discoveries.data?.discoveries ?? [];
  adapter.useWatchScans(projectId, rows);
  const total = discoveries.data?.totalCount ?? 0;
  useClampedPage({ page, setPage, pageSize, total: discoveries.data?.totalCount });
  const can = (action: ProjectPermissionPkiDiscoveryActions) =>
    access.discovery(action) ? undefined : RESTRICTED;
  const createReason =
    can(ProjectPermissionPkiDiscoveryActions.Create) ??
    (isPlanLoading ? "Checking your plan" : undefined);
  const runScanBlockedReason = useRunScanBlockedReason(rows, {
    permissionReason: can(ProjectPermissionPkiDiscoveryActions.RunScan),
    isStarting: triggerScan.isPending
  });

  const startCreate = () => {
    if (lacksDiscovery) {
      openUpgradeGate({
        intent: CertificateDiscoveryUpgradeIntent,
        paywallKey: "cert-manager.discovery-jobs"
      });
      return;
    }
    setCreating(true);
  };

  const runScan = async (discovery: TPkiDiscovery) => {
    try {
      await triggerScan.mutateAsync({ discoveryId: discovery.id, projectId });
    } catch (scanError) {
      failed(`Couldn't start a scan for ${discovery.name}`, scanError);
    }
  };

  const href = (discovery: TPkiDiscovery) =>
    orgHref(orgId, `/cert-manager/discovery/${discovery.id}`);

  const columns: DataTableColumn<TPkiDiscovery>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      minWidth: 200,
      text: (discovery) => discovery.name,
      secondary: (discovery) => discovery.description || undefined,
      render: (discovery) => <RowLink link={go.link(href(discovery))}>{discovery.name}</RowLink>
    },
    {
      id: "type",
      header: "Type",
      width: 208,
      render: (discovery) => <DiscoveryTypeLabel type={discovery.discoveryType} size="sm" />
    },
    {
      id: "target",
      header: "Target",
      width: 176,
      render: (discovery) => <BadgeList items={targetItems(discovery)} max={1} mono />
    },
    {
      id: "scope",
      header: "Scope",
      width: 184,
      render: (discovery) => <BadgeList items={scopeItems(discovery)} max={1} mono />
    },
    {
      id: "status",
      header: "Status",
      width: 120,
      render: (discovery) => <DiscoveryStatusBadge discovery={discovery} />
    },
    {
      id: "scanned",
      header: "Last completed scan",
      width: 160,
      render: (discovery) =>
        discovery.lastScannedAt ? timestamp(discovery.lastScannedAt) : "Never"
    }
  ];

  const empty = debouncedSearch ? (
    <NoResultsState onClear={() => setSearch("")} />
  ) : (
    <EmptyState
      size="sm"
      icon="radar"
      title="No discovery jobs yet"
      description="Add a job to scan your network or your servers for certificates."
      actions={
        <Button variant="outline" icon="plus" disabledReason={createReason} onClick={startCreate}>
          Add job
        </Button>
      }
    />
  );

  return (
    <Stack gap="toolbar">
      <Inline gap={12} align="center" wrap={false}>
        <Input
          icon="search"
          aria-label="Search discovery jobs"
          placeholder="Search by name or description"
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
        <Button variant="accent" icon="plus" disabledReason={createReason} onClick={startCreate}>
          Add job
        </Button>
      </Inline>
      <DataTable
        label="Discovery jobs"
        rows={rows}
        columns={columns}
        {...listState(discoveries, { failedTitle: "Couldn't load discovery jobs", empty })}
        refreshing={searchPending.results}
        getRowId={(discovery) => discovery.id}
        rowLabel={(discovery) => discovery.name}
        isRowMuted={(discovery) => !discovery.isActive}
        persistentStatus={total ? `${total} ${total === 1 ? "job" : "jobs"}` : undefined}
        rowActions={{
          inline: [
            {
              label: "Run scan",
              icon: "sync",
              disabledReason: runScanBlockedReason,
              onSelect: runScan
            }
          ],
          renderMenu: (discovery) => (
            <>
              <DropdownMenuItem
                disabledReason={can(ProjectPermissionPkiDiscoveryActions.Edit)}
                onSelect={() => setEditing(discovery)}
              >
                <Icon name="pencil" />
                Edit job
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabledReason={can(ProjectPermissionPkiDiscoveryActions.Delete)}
                onSelect={() => setDeleting(discovery)}
              >
                <Icon name="trash" />
                Delete job
              </DropdownMenuItem>
            </>
          )
        }}
        pagination={
          showPagination(total) ? (
            <Pagination
              label="Discovery job pages"
              variant="compact"
              page={page}
              onPageChange={setPage}
              total={total}
              pageSize={pageSize}
              pageSizeOptions={[25, 50, 100]}
              onPageSizeChange={(next) => {
                setPageSize(next);
                setPage(1);
              }}
            />
          ) : undefined
        }
      />
      <DiscoveryJobSheet open={creating} projectId={projectId} onClose={() => setCreating(false)} />
      <DiscoveryJobSheet
        open={Boolean(editing)}
        projectId={projectId}
        discovery={editing}
        onClose={() => setEditing(undefined)}
      />
      <DeleteDiscoveryDialog discovery={deleting} onClose={() => setDeleting(undefined)} />
      {upgradeGate}
    </Stack>
  );
};
