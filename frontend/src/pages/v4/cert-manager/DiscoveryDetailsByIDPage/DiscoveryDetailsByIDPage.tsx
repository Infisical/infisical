import { useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { DetailLayout, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { Loader } from "@infisical/cipher/ui/loader";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Tooltip, TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useParams } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionPkiDiscoveryActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { isOwnScanInFlight, useScanPollInterval } from "@app/hooks/api/pkiDiscovery/polling";
import {
  PkiDiscoveryScannedTargetStatus,
  PkiDiscoveryType,
  type TPkiDiscovery,
  type TPkiDiscoveryScan,
  type TPkiDiscoveryScannedTarget,
  type TPkiInstallation,
  WindowsCertificateStoreLabels
} from "@app/hooks/api/pkiDiscovery/types";

import { errorMessage, failed, saved } from "../../access/toast";
import { AccessRestricted, Muted, projectPermission, RESTRICTED } from "../../access/ui";
import { copyText } from "../../clipboard";
import { usePageSize } from "../../components/use-page-size";
import { useV4Adapter } from "../../data/adapters";
import { orgHref, useGo, v4Path } from "../../links";
import { useCertManagerProjectId } from "../components/certificate";
import {
  BadgeList,
  DeleteDiscoveryDialog,
  DiscoveryStatusBadge,
  DiscoveryTypeLabel,
  installationName,
  parsePorts,
  ScanStatusBadge,
  timestamp,
  useDiscoveryAccess
} from "../DiscoveryPage/discovery-shared";
import { isDiscoveryMissing } from "../DiscoveryPage/discovery-state";
import { DiscoveryJobSheet } from "../DiscoveryPage/job-sheet";
import { useRunScanBlockedReason } from "../DiscoveryPage/scan-cooldown";

const routeId = v4Path("/organizations/$orgId/cert-manager/discovery/$discoveryId");

const enabled = (value?: boolean) => (
  <Badge tone={value ? "ok" : "outline"} dot>
    {value ? "Enabled" : "Disabled"}
  </Badge>
);

const targetItems = (discovery: TPkiDiscovery) => {
  const { targetConfig } = discovery;
  const connectionNames = new Map((discovery.connections ?? []).map((c) => [c.id, c.name]));
  const connections = (targetConfig.connectionIds ?? []).map(
    (id) => connectionNames.get(id) ?? "Deleted connection"
  );
  if (discovery.discoveryType === PkiDiscoveryType.LinuxServer)
    return [
      ["Connections", <BadgeList wrap key="hosts" items={connections} max={3} />],
      [
        "Search folders",
        <BadgeList wrap key="search" items={targetConfig.searchFolderPaths ?? []} max={3} mono />
      ],
      ...(targetConfig.skipFolderPaths?.length
        ? [
            [
              "Skip folders",
              <BadgeList wrap key="skip" items={targetConfig.skipFolderPaths} max={3} mono />
            ] as const
          ]
        : []),
      ["Folder depth", String(targetConfig.maxFolderDepth ?? "-")],
      ["Include trust stores and CA bundles", enabled(targetConfig.importStandaloneCaCertificates)]
    ] as const;
  if (discovery.discoveryType === PkiDiscoveryType.Kubernetes)
    return [
      ["Connections", <BadgeList wrap key="clusters" items={connections} max={3} />],
      [
        "Namespaces",
        targetConfig.namespaces?.length ? (
          <BadgeList wrap key="namespaces" items={targetConfig.namespaces} max={3} mono />
        ) : (
          "All namespaces"
        )
      ]
    ] as const;
  if (discovery.discoveryType === PkiDiscoveryType.AwsAcm)
    return [
      ["Connections", <BadgeList wrap key="accounts" items={connections} max={3} />],
      ["Regions", <BadgeList wrap key="regions" items={targetConfig.regions ?? []} max={3} mono />]
    ] as const;
  if (discovery.discoveryType === PkiDiscoveryType.WindowsServer)
    return [
      ["Connections", <BadgeList wrap key="hosts" items={connections} max={3} />],
      [
        "Certificate stores",
        <BadgeList
          wrap
          key="stores"
          items={(targetConfig.certificateStores ?? []).map(
            (store) => WindowsCertificateStoreLabels[store] ?? store
          )}
          max={2}
        />
      ],
      ["Include CA certificates", enabled(targetConfig.importStandaloneCaCertificates)]
    ] as const;
  const ports = parsePorts(targetConfig.ports);
  return [
    ...(targetConfig.domains?.length
      ? [
          [
            "Domains",
            <BadgeList wrap key="domains" items={targetConfig.domains} max={3} mono />
          ] as const
        ]
      : []),
    ...(targetConfig.ipRanges?.length
      ? [
          [
            "IP ranges",
            <BadgeList wrap key="ips" items={targetConfig.ipRanges} max={3} mono />
          ] as const
        ]
      : []),
    ["Ports", <BadgeList wrap key="ports" items={ports.length ? ports : ["443"]} max={5} mono />]
  ] as const;
};

const INSTALLATIONS_REMOVED_HINT =
  "Installations no longer found in a region or namespace the scan read completely. Their certificates stay in your inventory.";

const REMOVES_INSTALLATIONS = new Set([PkiDiscoveryType.Kubernetes, PkiDiscoveryType.AwsAcm]);

const MAX_LISTED_REGION_PAIRS = 20;

const SCANNED_TARGET_STATUS_SUFFIX: Record<PkiDiscoveryScannedTargetStatus, string> = {
  [PkiDiscoveryScannedTargetStatus.Complete]: "",
  [PkiDiscoveryScannedTargetStatus.Partial]: " (partial)",
  [PkiDiscoveryScannedTargetStatus.Failed]: " (failed)",
  [PkiDiscoveryScannedTargetStatus.Ignored]: " (ignored, the job changed)"
};

const scannedTargetLabel = ({
  connectionName,
  accountId,
  region,
  status,
  readBy
}: TPkiDiscoveryScannedTarget) =>
  `${connectionName} (${accountId ?? "account unknown"}): ${region}${SCANNED_TARGET_STATUS_SUFFIX[status]}${readBy ? ` (read through ${readBy})` : ""}`;

const ScannedTargetsCount = ({ scan }: { scan: TPkiDiscoveryScan }) => {
  const targets = scan.scannedTargets;
  if (!targets?.length) return scan.targetsScannedCount;
  const hidden =
    (scan.scannedTargetsCount ?? targets.length) -
    Math.min(targets.length, MAX_LISTED_REGION_PAIRS);
  const seen = new Map<string, number>();
  const lines = targets
    .slice(0, MAX_LISTED_REGION_PAIRS)
    .sort((a, b) => a.connectionName.localeCompare(b.connectionName))
    .map((target) => {
      const label = scannedTargetLabel(target);
      const occurrence = (seen.get(label) ?? 0) + 1;
      seen.set(label, occurrence);
      return { label, key: `${label}#${occurrence}` };
    });
  return (
    <Tooltip
      content={
        <Stack gap={2}>
          {lines.map((line) => (
            <span key={line.key}>{line.label}</span>
          ))}
          {hidden > 0 && <span>{`and ${hidden} more`}</span>}
        </Stack>
      }
    >
      <span>{scan.targetsScannedCount}</span>
    </Tooltip>
  );
};

const formatDuration = (startedAt: string, completedAt: string) => {
  const seconds = (new Date(completedAt).getTime() - new Date(startedAt).getTime()) / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.floor(seconds % 60)}s`;
};

export const ScanRuns = ({
  discovery,
  projectId,
  scanPollMs
}: {
  discovery: TPkiDiscovery;
  projectId: string;
  scanPollMs: number | false;
}) => {
  const adapter = useV4Adapter("pkiDiscovery");
  const access = useDiscoveryAccess(projectId);
  const triggerScan = adapter.useTriggerScan();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize, showPagination] = usePageSize("pkiDiscoveryScansTable", 10);
  const { data, isPending, error, isFetching, refetch } = adapter.useScanHistory(
    { discoveryId: discovery.id, offset: (page - 1) * pageSize, limit: pageSize },
    { refetchInterval: scanPollMs }
  );
  const scans = data?.scans ?? [];
  const total = data?.totalCount ?? 0;
  const isAwsAcm = discovery.discoveryType === PkiDiscoveryType.AwsAcm;
  const blocked = useRunScanBlockedReason([discovery], {
    permissionReason: access.discovery(ProjectPermissionPkiDiscoveryActions.RunScan)
      ? undefined
      : RESTRICTED,
    isStarting: triggerScan.isPending
  })(discovery);

  const runScan = async () => {
    try {
      await triggerScan.mutateAsync({ discoveryId: discovery.id, projectId });
    } catch (scanError) {
      failed(`Couldn't start a scan for ${discovery.name}`, scanError);
    }
  };

  const columns: DataTableColumn<TPkiDiscoveryScan>[] = [
    {
      id: "started",
      header: "Started",
      primary: true,
      width: 148,
      render: (scan) => timestamp(scan.startedAt)
    },
    {
      id: "status",
      header: "Status",
      width: 116,
      render: (scan) => <ScanStatusBadge status={scan.status} />
    },
    {
      id: "targets",
      header: isAwsAcm ? "Regions scanned" : "Targets",
      width: isAwsAcm ? 144 : 88,
      align: "end",
      render: (scan) => <ScannedTargetsCount scan={scan} />
    },
    {
      id: "certs",
      header: "Certs found",
      width: 112,
      align: "end",
      render: (scan) => scan.certificatesFoundCount
    },
    {
      id: "installations",
      header: "Installations",
      width: 120,
      align: "end",
      render: (scan) => scan.installationsFoundCount
    },
    ...(REMOVES_INSTALLATIONS.has(discovery.discoveryType)
      ? [
          {
            id: "removed",
            header: "Installations removed",
            width: 184,
            align: "end",
            render: (scan) => (
              <Tooltip content={INSTALLATIONS_REMOVED_HINT}>
                <span>{scan.installationsRemovedCount}</span>
              </Tooltip>
            )
          } satisfies DataTableColumn<TPkiDiscoveryScan>
        ]
      : []),
    {
      id: "duration",
      header: "Duration",
      width: 88,
      align: "end",
      render: (scan) => (scan.completedAt ? formatDuration(scan.startedAt, scan.completedAt) : null)
    },
    {
      id: "message",
      header: "Message",
      grow: true,
      minWidth: 120,
      render: (scan) =>
        scan.errorMessage ? (
          <Tooltip content={scan.errorMessage}>
            <span>{scan.errorMessage}</span>
          </Tooltip>
        ) : (
          <Muted>-</Muted>
        )
    }
  ];

  return (
    <Card
      variant="framed"
      flush
      title="Scan runs"
      action={
        <Button
          variant="outline"
          icon="sync"
          loading={triggerScan.isPending}
          disabledReason={blocked}
          onClick={runScan}
        >
          Run scan
        </Button>
      }
    >
      <DataTable
        label="Scan runs"
        rows={scans}
        columns={columns}
        loading={isPending && !error}
        loadingRows={3}
        getRowId={(scan) => scan.id}
        rowLabel={(scan) => timestamp(scan.startedAt)}
        empty={
          error ? (
            <EmptyState
              ghost={false}
              size="sm"
              icon="alert-c"
              title="Couldn't load scan runs"
              description={errorMessage(error)}
              actions={
                <Button variant="outline" loading={isFetching} onClick={() => refetch()}>
                  Try again
                </Button>
              }
            />
          ) : (
            <EmptyState size="sm" icon="history" title="No scans yet" />
          )
        }
        pagination={
          showPagination(total) ? (
            <Pagination
              label="Scan run pages"
              variant="compact"
              page={page}
              onPageChange={setPage}
              total={total}
              pageSize={pageSize}
              pageSizeOptions={[10, 25, 50]}
              onPageSizeChange={(next) => {
                setPageSize(next);
                setPage(1);
              }}
            />
          ) : undefined
        }
      />
    </Card>
  );
};

export const FoundInstallations = ({
  orgId,
  discoveryId,
  projectId,
  scanPollMs
}: {
  orgId: string;
  discoveryId: string;
  projectId: string;
  scanPollMs: number | false;
}) => {
  const go = useGo();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize, showPagination] = usePageSize(
    "pkiDiscoveryDetailInstallationsTable",
    10
  );
  const { data, isPending, error, isFetching, refetch } = useV4Adapter(
    "pkiDiscovery"
  ).useInstallations(
    { projectId, discoveryId, offset: (page - 1) * pageSize, limit: pageSize },
    { refetchInterval: scanPollMs }
  );
  const rows = data?.installations ?? [];
  const total = data?.totalCount ?? 0;
  const columns: DataTableColumn<TPkiInstallation>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      minWidth: 200,
      text: (installation) => installationName(installation),
      render: (installation) => (
        <RowLink
          link={go.link(orgHref(orgId, `/cert-manager/discovery/installations/${installation.id}`))}
        >
          {installationName(installation)}
        </RowLink>
      )
    },
    {
      id: "certificate",
      header: "Certificate",
      width: 200,
      text: (installation) => installation.primaryCertName ?? "",
      render: (installation) => installation.primaryCertName
    },
    {
      id: "gateway",
      header: "Gateway",
      width: 140,
      render: (installation) => installation.locationDetails.gatewayName
    },
    {
      id: "seen",
      header: "Last seen",
      width: 160,
      render: (installation) => timestamp(installation.lastSeenAt)
    }
  ];
  return (
    <Card variant="framed" flush title="Installations">
      <DataTable
        label="Installations found by this job"
        rows={rows}
        columns={columns}
        loading={isPending && !error}
        loadingRows={3}
        getRowId={(installation) => installation.id}
        rowLabel={(installation) => installationName(installation)}
        empty={
          error ? (
            <EmptyState
              ghost={false}
              size="sm"
              icon="alert-c"
              title="Couldn't load installations"
              description={errorMessage(error)}
              actions={
                <Button variant="outline" loading={isFetching} onClick={() => refetch()}>
                  Try again
                </Button>
              }
            />
          ) : (
            <EmptyState size="sm" icon="server" title="No installations found" />
          )
        }
        pagination={
          showPagination(total) ? (
            <Pagination
              label="Installation pages"
              variant="compact"
              page={page}
              onPageChange={setPage}
              total={total}
              pageSize={pageSize}
              pageSizeOptions={[10, 25, 50]}
              onPageSizeChange={(next) => {
                setPageSize(next);
                setPage(1);
              }}
            />
          ) : undefined
        }
      />
    </Card>
  );
};

const DiscoveryDetail = ({
  orgId,
  projectId,
  discovery
}: {
  orgId: string;
  projectId: string;
  discovery: TPkiDiscovery;
}) => {
  const go = useGo();
  const access = useDiscoveryAccess(projectId);
  const isScanRunning = isOwnScanInFlight(discovery);
  const scanPollMs = useScanPollInterval(isScanRunning);
  useV4Adapter("pkiDiscovery").useRefreshAfterScan(discovery.id, projectId, isScanRunning);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const listHref = orgHref(orgId, "/cert-manager/discovery");
  const blocked = (action: ProjectPermissionPkiDiscoveryActions) =>
    access.discovery(action) ? undefined : RESTRICTED;

  return (
    <Stack gap={24}>
      <PageHeader
        breadcrumb={[{ label: "Discovery jobs", link: go.link(listHref) }]}
        title={discovery.name}
        badges={
          discovery.isAutoScanEnabled ? (
            <Badge tone="info" dot size="control-sm" collapse>
              Auto-scan
            </Badge>
          ) : undefined
        }
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button layout="trigger" variant="outline" icon="more">
                More
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onSelect={async () => {
                  if (await copyText(discovery.id)) saved("Discovery job ID copied");
                }}
              >
                <Icon name="copy" />
                Copy job ID
              </DropdownMenuItem>
              <DropdownMenuItem
                disabledReason={blocked(ProjectPermissionPkiDiscoveryActions.Edit)}
                onSelect={() => setEditing(true)}
              >
                <Icon name="pencil" />
                Edit job
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabledReason={blocked(ProjectPermissionPkiDiscoveryActions.Delete)}
                onSelect={() => setDeleting(true)}
              >
                <Icon name="trash" />
                Delete job
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      <DetailLayout
        asideLabel="Discovery job details"
        aside={
          <Card variant="framed" title="Details">
            <DataList
              variant="props"
              density="compact"
              items={[
                ...(discovery.description
                  ? ([["Description", discovery.description]] as const)
                  : []),
                ["Type", <DiscoveryTypeLabel key="type" type={discovery.discoveryType} />],
                [
                  "Status",
                  <DiscoveryStatusBadge key="status" discovery={discovery} showWarnings={false} />
                ],
                ...(discovery.lastScanMessage
                  ? ([["Last scan result", discovery.lastScanMessage]] as const)
                  : []),
                ...(discovery.gatewayName ? ([["Gateway", discovery.gatewayName]] as const) : []),
                ...(discovery.gatewayPoolName
                  ? ([["Gateway pool", discovery.gatewayPoolName]] as const)
                  : []),
                [
                  "Last completed scan",
                  discovery.lastScannedAt ? timestamp(discovery.lastScannedAt) : "Never"
                ],
                ["Auto-scan", enabled(discovery.isAutoScanEnabled)],
                ...(discovery.isAutoScanEnabled && discovery.scanIntervalDays
                  ? ([
                      [
                        "Scan interval",
                        `Every ${discovery.scanIntervalDays} day${discovery.scanIntervalDays > 1 ? "s" : ""}`
                      ]
                    ] as const)
                  : []),
                ...targetItems(discovery)
              ]}
            />
          </Card>
        }
      >
        <ScanRuns discovery={discovery} projectId={projectId} scanPollMs={scanPollMs} />
        <FoundInstallations
          orgId={orgId}
          discoveryId={discovery.id}
          projectId={projectId}
          scanPollMs={scanPollMs}
        />
      </DetailLayout>
      <DiscoveryJobSheet
        open={editing}
        projectId={projectId}
        discovery={discovery}
        onClose={() => setEditing(false)}
      />
      <DeleteDiscoveryDialog
        discovery={deleting ? discovery : undefined}
        onClose={() => setDeleting(false)}
        onDeleted={() => go(listHref)}
      />
    </Stack>
  );
};

const Page = () => {
  const { orgId, discoveryId } = useParams({ from: routeId });
  const { projectId, isPending: isResolving } = useCertManagerProjectId(orgId);
  const access = useDiscoveryAccess(projectId ?? "");
  const {
    data: discovery,
    isPending,
    error,
    isFetching,
    refetch
  } = useV4Adapter("pkiDiscovery").useDiscovery(discoveryId);
  if (isResolving || access.isPending || isPending)
    return <Loader size="page" label="Loading discovery job" />;
  if (!access.discovery(ProjectPermissionPkiDiscoveryActions.Read))
    return (
      <AccessRestricted
        missing={[
          projectPermission(
            ProjectPermissionPkiDiscoveryActions.Read,
            ProjectPermissionSub.PkiDiscovery
          )
        ]}
      />
    );
  if (!discovery && error && !isDiscoveryMissing(error))
    return (
      <EmptyState
        icon="alert-c"
        title="Couldn't load this discovery job"
        description={errorMessage(error)}
        actions={
          <Button variant="outline" loading={isFetching} onClick={() => refetch()}>
            Try again
          </Button>
        }
      />
    );
  if (!discovery || !projectId)
    return (
      <EmptyState
        icon="radar"
        title="Discovery job not found"
        description="It may have been deleted, or you may not have access to it."
        actions={
          <Button variant="outline" asChild>
            <a href={orgHref(orgId, "/cert-manager/discovery")}>Back to discovery jobs</a>
          </Button>
        }
      />
    );
  return <DiscoveryDetail orgId={orgId} projectId={projectId} discovery={discovery} />;
};

export const DiscoveryDetailsByIDPage = () => (
  <TooltipProvider>
    <PageTitle title="Discovery job" />
    <Page />
  </TooltipProvider>
);
