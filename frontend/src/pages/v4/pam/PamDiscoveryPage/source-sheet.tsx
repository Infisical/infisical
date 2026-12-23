import { useId, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { FloatingActionBar } from "@infisical/cipher/ui/floating-action-bar";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Link } from "@infisical/cipher/ui/link";
import { DataList } from "@infisical/cipher/ui/list";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import {
  Sheet,
  SheetAside,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader
} from "@infisical/cipher/ui/sheet";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@infisical/cipher/ui/tabs";
import { Meta, SmallText } from "@infisical/cipher/ui/text";
import { useParams } from "@tanstack/react-router";
import { format } from "date-fns";

import {
  PamDiscoveryType,
  type TPamAccountTypeMetadata,
  type TPamDiscoveredAccount,
  type TPamDiscoveryRun,
  type TPamDiscoverySource,
  type TPamStaleAccount
} from "@app/hooks/api/pam";
import { useDebounce } from "@app/hooks/useDebounce";
import { PamSheetTab } from "@app/hooks/usePamSheetState";
import { ProviderIcon } from "@app/pages/v4/components/provider-icon";
import { ProviderLogo } from "@app/pages/v4/components/provider-logo";

import { failed, saved } from "../../access/toast";
import { usePageSize } from "../../components/use-page-size";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { SaveActions, useSheetDiscardGuard } from "../sheet-save";
import { SourceFields } from "./config-fields";
import { ImportDialog } from "./import-dialog";
import {
  accountLabel,
  SCHEDULE_LABELS,
  sourceFormErrors,
  sourceFormOf,
  sourcePayload,
  type TSourceForm
} from "./source-form";
import { DiscoveryStatus } from "./status";

const formatDate = (value?: string | null) =>
  value ? format(new Date(value), "MMM d, yyyy h:mm a") : undefined;

const TypeCell = ({ type, meta }: { type: string; meta?: TPamAccountTypeMetadata }) => (
  <Inline gap={8} align="center" wrap={false}>
    {meta && <ProviderIcon icon={meta.icon} alt="" size="sm" />}
    <span>{meta?.name ?? type}</span>
  </Inline>
);

const usePaging = (table: string) => {
  const [search, setSearch] = useState("");
  const [debounced] = useDebounce(search);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize(table, 20);
  return {
    search,
    setSearch: (next: string) => {
      setSearch(next);
      setPage(1);
    },
    params: { search: debounced, offset: (page - 1) * perPage, limit: perPage },
    pagination: (total: number, label: string) =>
      total > 0 ? (
        <Pagination
          label={label}
          variant="compact"
          page={page}
          onPageChange={setPage}
          total={total}
          pageSize={perPage}
          pageSizeOptions={[10, 20, 50, 100]}
          onPageSizeChange={(next) => {
            setPerPage(next);
            setPage(1);
          }}
        />
      ) : undefined
  };
};

const StagedTab = ({
  source,
  typeMap,
  showDependencies
}: {
  source: TPamDiscoverySource;
  typeMap: Map<string, TPamAccountTypeMetadata>;
  showDependencies: boolean;
}) => {
  const paging = usePaging("pamDiscoveredAccountsTable");
  const { data, isPending } = useV4Adapter("pam").useDiscoveredAccounts(source.id, paging.params);
  const [selected, setSelected] = useState<Record<string, TPamDiscoveredAccount>>({});
  const [importing, setImporting] = useState(false);
  const rows = data?.discoveredAccounts ?? [];
  const rowIds = new Set(rows.map((row) => row.id));
  const selectedAccounts = Object.values(selected);

  const columns: DataTableColumn<TPamDiscoveredAccount>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      text: (row) => row.name,
      render: (row) => row.name
    },
    {
      id: "type",
      header: "Type",
      width: 200,
      render: (row) => <TypeCell type={row.accountType} meta={typeMap.get(row.accountType)} />
    },
    ...(showDependencies
      ? [
          {
            id: "dependencies",
            header: "Dependencies",
            width: 128,
            render: (row: TPamDiscoveredAccount) =>
              row.dependencyCount > 0 ? <Badge tone="soft">{row.dependencyCount}</Badge> : null
          }
        ]
      : [])
  ];

  return (
    <Stack gap={16}>
      <Input
        icon="search"
        aria-label="Search staged accounts"
        placeholder="Search accounts..."
        value={paging.search}
        onChange={(event) => paging.setSearch(event.target.value)}
      />
      <DataTable
        ghost={false}
        label="Staged accounts"
        rows={rows}
        columns={columns}
        loading={isPending}
        getRowId={(row) => row.id}
        rowLabel={(row) => row.name}
        selectable
        selectedIds={Object.keys(selected).filter((id) => rowIds.has(id))}
        onSelectionChange={(ids) =>
          setSelected((current) => {
            const next = { ...current };
            const picked = new Set(ids);
            rows.forEach((row) => {
              if (picked.has(row.id)) next[row.id] = row;
              else delete next[row.id];
            });
            return next;
          })
        }
        empty={
          paging.params.search ? (
            <NoResultsState onClear={() => paging.setSearch("")} />
          ) : (
            <EmptyState
              size="sm"
              media="bare"
              icon="radar"
              title="No staged accounts. Run a scan to discover accounts."
            />
          )
        }
        pagination={paging.pagination(data?.totalCount ?? 0, "Staged account pages")}
        actionBar={
          selectedAccounts.length > 0 ? (
            <FloatingActionBar
              label="Selected account actions"
              count={selectedAccounts.length}
              onClear={() => setSelected({})}
              noun={selectedAccounts.length === 1 ? "account" : "accounts"}
              actions={[
                { label: "Import accounts", icon: "download", onClick: () => setImporting(true) }
              ]}
            />
          ) : undefined
        }
      />
      <ImportDialog
        open={importing}
        onOpenChange={setImporting}
        sourceId={source.id}
        credentialAccountId={source.credentialAccountId}
        accounts={selectedAccounts}
        onImported={(ids) =>
          setSelected((current) =>
            Object.fromEntries(Object.entries(current).filter(([id]) => !new Set(ids).has(id)))
          )
        }
      />
    </Stack>
  );
};

const StaleTab = ({
  source,
  typeMap
}: {
  source: TPamDiscoverySource;
  typeMap: Map<string, TPamAccountTypeMetadata>;
}) => {
  const { orgId } = useParams({ from: v4Path("/organizations/$orgId") });
  const paging = usePaging("pamStaleAccountsTable");
  const { data, isPending } = useV4Adapter("pam").useStaleAccounts(source.id, paging.params);

  const columns: DataTableColumn<TPamStaleAccount>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      text: (row) => row.name,
      render: (row) => (
        <RowLink
          link={{
            to: v4Path("/organizations/$orgId/$"),
            params: { orgId, _splat: `pam/accounts/${row.accountType}/${row.accountId}/access` }
          }}
        >
          {row.name}
        </RowLink>
      )
    },
    {
      id: "folder",
      header: "Folder",
      width: 176,
      text: (row) => row.folderName ?? ""
    },
    {
      id: "type",
      header: "Type",
      width: 200,
      render: (row) => <TypeCell type={row.accountType} meta={typeMap.get(row.accountType)} />
    },
    {
      id: "lastSeen",
      header: "Last seen",
      width: 184,
      render: (row) => {
        const lastSeen = formatDate(row.lastDiscoveredAt);
        return lastSeen ? <Meta mono={false}>{lastSeen}</Meta> : null;
      }
    }
  ];

  return (
    <Stack gap={16}>
      <SmallText muted>
        Imported accounts the latest scan no longer found. They keep working, including rotation and
        access, so delete the ones that are really gone.
      </SmallText>
      <Input
        icon="search"
        aria-label="Search stale accounts"
        placeholder="Search accounts..."
        value={paging.search}
        onChange={(event) => paging.setSearch(event.target.value)}
      />
      <DataTable
        ghost={false}
        label="Stale accounts"
        rows={data?.accounts ?? []}
        columns={columns}
        loading={isPending}
        getRowId={(row) => row.id}
        rowLabel={(row) => row.name}
        empty={
          paging.params.search ? (
            <NoResultsState onClear={() => paging.setSearch("")} />
          ) : (
            <EmptyState
              size="sm"
              media="bare"
              icon="check-c"
              title="No stale accounts. The latest scan found everything imported from this source."
            />
          )
        }
        pagination={paging.pagination(data?.totalCount ?? 0, "Stale account pages")}
      />
    </Stack>
  );
};

const RunResult = ({ run }: { run: TPamDiscoveryRun }) => {
  if (run.status === "failed")
    return <SmallText preWrap>{run.errorMessage ?? "The scan failed"}</SmallText>;
  const machineErrors = run.machineErrors ?? [];
  const skippedAccounts = run.skippedAccountCount ?? 0;
  const skippedDependencies = run.skippedDependencyCount ?? 0;
  return (
    <Stack gap={8}>
      <Inline gap={12}>
        <span>{`${run.discoveredCount} ${run.discoveredCount === 1 ? "account" : "accounts"}, ${run.newCount} new`}</span>
        {typeof run.dependencyCount === "number" && (
          <Meta mono={false}>
            {`${run.dependencyCount} ${run.dependencyCount === 1 ? "dependency" : "dependencies"}, ${run.newDependencyCount ?? 0} new`}
          </Meta>
        )}
      </Inline>
      {(skippedAccounts > 0 || skippedDependencies > 0) && (
        <Alert tone="warn" title="Some results were not stored because of your plan limits">
          <Stack gap={4}>
            {skippedAccounts > 0 && (
              <SmallText>{`${skippedAccounts} newly found ${skippedAccounts === 1 ? "account was" : "accounts were"} not stored. This discovery source has reached its account limit.`}</SmallText>
            )}
            {skippedDependencies > 0 && (
              <SmallText>{`${skippedDependencies} ${skippedDependencies === 1 ? "dependency was" : "dependencies were"} not stored. Some accounts have reached their dependency limit.`}</SmallText>
            )}
          </Stack>
        </Alert>
      )}
      {machineErrors.length > 0 && (
        <Alert tone="warn" title="The scan couldn't complete on some machines">
          <Stack gap={4}>
            {machineErrors.map((entry) => (
              <SmallText key={entry.machine}>{`${entry.machine}: ${entry.error}`}</SmallText>
            ))}
          </Stack>
        </Alert>
      )}
    </Stack>
  );
};

const RunsTab = ({ runs, isPending }: { runs: TPamDiscoveryRun[]; isPending: boolean }) => (
  <DataTable
    ghost={false}
    label="Scan history"
    rows={runs}
    loading={isPending}
    getRowId={(row) => row.id}
    rowLabel={(row) => formatDate(row.startedAt) ?? row.id}
    columns={[
      {
        id: "started",
        header: "Started",
        width: 184,
        primary: true,
        text: (row) => formatDate(row.startedAt) ?? ""
      },
      {
        id: "status",
        header: "Status",
        width: 128,
        render: (row) => <DiscoveryStatus run status={row.status} />
      },
      {
        id: "result",
        header: "Result",
        grow: true,
        wrap: true,
        render: (row) => <RunResult run={row} />
      }
    ]}
    empty={
      <EmptyState
        size="sm"
        media="bare"
        icon="history"
        title="This source has not been scanned yet"
      />
    }
  />
);

const ConfigurationTab = ({
  source,
  draft,
  onDraft
}: {
  source: TPamDiscoverySource;
  draft?: TSourceForm;
  onDraft: (draft?: TSourceForm) => void;
}) => {
  const form = draft ?? sourceFormOf(source);
  const errors = draft ? sourceFormErrors(source.discoveryType, form) : {};

  return (
    <SettingsCard title="Configuration">
      <SourceFields
        type={source.discoveryType}
        form={form}
        errors={errors}
        onChange={(patch) => onDraft({ ...form, ...patch })}
      />
    </SettingsCard>
  );
};

const ConfigurationActions = ({
  source,
  draft,
  onDraft
}: {
  source: TPamDiscoverySource;
  draft?: TSourceForm;
  onDraft: (draft?: TSourceForm) => void;
}) => {
  const updateSource = useV4Adapter("pam").useUpdateDiscoverySource();
  const hasErrors = draft
    ? Object.keys(sourceFormErrors(source.discoveryType, draft)).length > 0
    : false;
  const save = async () => {
    if (!draft) return;
    try {
      await updateSource.mutateAsync({
        sourceId: source.id,
        discoveryType: source.discoveryType,
        ...sourcePayload(source.discoveryType, draft)
      });
      saved(`Discovery source "${draft.name.trim()}" updated`);
      onDraft();
    } catch (error) {
      failed("Could not update the discovery source", error);
    }
  };
  return (
    <SaveActions
      dirty={Boolean(draft)}
      pending={updateSource.isPending}
      disabledReason={hasErrors ? "Fix the highlighted fields first" : undefined}
      onDiscard={() => onDraft()}
      onSave={save}
    />
  );
};

const SourceBody = ({
  source,
  tab,
  draft,
  onDraft
}: {
  source: TPamDiscoverySource;
  tab: PamSheetTab;
  draft?: TSourceForm;
  onDraft: (draft?: TSourceForm) => void;
}) => {
  const pam = useV4Adapter("pam");
  const { data: accountTypes = [] } = pam.useAccountTypes();
  const runsQuery = pam.useDiscoveryRuns(source.id, { refetchInterval: 5000 });
  const runs = runsQuery.data ?? [];
  const typeMap = new Map(accountTypes.map((meta) => [meta.type as string, meta]));
  const showDependencies =
    source.discoveryType !== PamDiscoveryType.Postgres &&
    source.discoveryType !== PamDiscoveryType.MsSQL;

  return (
    <>
      {tab === PamSheetTab.General && (
        <StagedTab source={source} typeMap={typeMap} showDependencies={showDependencies} />
      )}
      {tab === PamSheetTab.Stale && <StaleTab source={source} typeMap={typeMap} />}
      {tab === PamSheetTab.Runs && <RunsTab runs={runs} isPending={runsQuery.isPending} />}
      {tab === PamSheetTab.Configuration && (
        <ConfigurationTab source={source} draft={draft} onDraft={onDraft} />
      )}
    </>
  );
};

const SourceSummary = ({ source }: { source: TPamDiscoverySource }) => {
  const { orgId } = useParams({ from: v4Path("/organizations/$orgId") });
  const pam = useV4Adapter("pam");
  const { data: accounts = [] } = pam.useAccounts();
  const { data: runs = [] } = pam.useDiscoveryRuns(source.id, { refetchInterval: 5000 });
  const credential = accounts.find((entry) => entry.id === source.credentialAccountId);
  return (
    <DataList
      variant="props"
      items={[
        [
          "Status",
          <DiscoveryStatus key="status" status={runs[0]?.status} error={runs[0]?.errorMessage} />
        ],
        [
          "Credential account",
          credential ? (
            <Link
              key="credential"
              link={{
                to: v4Path("/organizations/$orgId/$"),
                params: {
                  orgId,
                  _splat: `pam/accounts/${credential.accountType}/${credential.id}/access`
                }
              }}
            >
              {accountLabel(credential)}
            </Link>
          ) : (
            "None"
          )
        ],
        ["Schedule", SCHEDULE_LABELS[source.schedule]],
        ["Last run", formatDate(source.lastRunAt) ?? "Never"]
      ]}
    />
  );
};

const SOURCE_TABS = [
  { value: PamSheetTab.General, label: "Staged accounts" },
  { value: PamSheetTab.Stale, label: "Stale accounts" },
  { value: PamSheetTab.Runs, label: "Runs" },
  { value: PamSheetTab.Configuration, label: "Configuration" }
];

export const SourceSheet = ({
  sourceId,
  tab,
  onTabChange,
  onClose
}: {
  sourceId?: string;
  tab?: PamSheetTab;
  onTabChange: (tab: string) => void;
  onClose: () => void;
}) => {
  const pam = useV4Adapter("pam");
  const { data: sources } = pam.useDiscoverySources();
  const triggerScan = pam.useTriggerDiscoveryScan();
  const [draft, setDraft] = useState<TSourceForm>();
  const [scanning, setScanning] = useState(false);
  const { data: types = [] } = pam.useDiscoveryTypes();
  const source = sources?.find((entry) => entry.id === sourceId);
  const typeMeta = types.find((entry) => entry.type === source?.discoveryType);
  const close = () => {
    setDraft(undefined);
    onClose();
  };
  const guard = useSheetDiscardGuard({
    dirty: Boolean(draft),
    onClose: close,
    onTabChange: (next) => {
      setDraft(undefined);
      onTabChange(next);
    }
  });
  const activeTab =
    tab && SOURCE_TABS.some(({ value }) => value === tab) ? tab : PamSheetTab.General;
  const tabsId = useId();

  const scan = async () => {
    if (!source) return;
    setScanning(true);
    try {
      await triggerScan.mutateAsync({ discoveryType: source.discoveryType, sourceId: source.id });
      saved("Scan started");
      onTabChange(PamSheetTab.Runs);
    } catch (error) {
      failed("Could not start the scan", error);
    } finally {
      setScanning(false);
    }
  };

  return (
    <>
      <Sheet open={Boolean(sourceId)} onOpenChange={(open) => !open && guard.requestClose()}>
        <SheetContent size="xl">
          <SheetAside
            mainLabel="Source"
            media={typeMeta && <ProviderLogo icon={typeMeta.icon} alt={typeMeta.name} />}
            title={source?.name ?? "Discovery source"}
            badges={
              source && <Badge tone="outline">{typeMeta?.name ?? source.discoveryType}</Badge>
            }
          >
            {source ? <SourceSummary source={source} /> : <Skeleton lines={4} />}
          </SheetAside>
          <SheetHeader
            tabs={
              source && (
                <Tabs value={activeTab} onChange={guard.requestTab}>
                  <TabsList aria-label="Discovery source sections">
                    {SOURCE_TABS.map(({ value, label }) => (
                      <TabsTrigger
                        key={value}
                        value={value}
                        id={`${tabsId}-${value}`}
                        aria-controls={`${tabsId}-panel`}
                      >
                        {label}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
              )
            }
          />
          <SheetBody
            {...(source && {
              role: "tabpanel",
              id: `${tabsId}-panel`,
              "aria-labelledby": `${tabsId}-${activeTab}`
            })}
          >
            {source ? (
              <SourceBody source={source} tab={activeTab} draft={draft} onDraft={setDraft} />
            ) : (
              <Stack gap={16}>
                <Skeleton height={32} width={240} />
                <Skeleton lines={6} />
              </Stack>
            )}
          </SheetBody>
          <SheetFooter>
            {source && activeTab === PamSheetTab.Configuration ? (
              <ConfigurationActions source={source} draft={draft} onDraft={setDraft} />
            ) : (
              <>
                <Button variant="outline" onClick={guard.requestClose}>
                  Close
                </Button>
                <Button
                  variant="accent"
                  icon="radar"
                  loading={scanning}
                  disabledReason={source ? undefined : "Loading the source"}
                  onClick={scan}
                >
                  Scan now
                </Button>
              </>
            )}
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog
        {...guard.discardDialogProps}
        description="Your unsaved changes to this discovery source will be lost."
      />
    </>
  );
};
