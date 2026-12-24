import { useState } from "react";
import { FilterBar, type FilterBarFilter } from "@infisical/cipher/patterns/filter-bar";
import { Badge, Count } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Loader } from "@infisical/cipher/ui/loader";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Tooltip, TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useParams, useSearch } from "@tanstack/react-router";
import FileSaver from "file-saver";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionCertificateActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { getCertSourceLabel } from "@app/helpers/certificateTable";
import type { EnrollmentType } from "@app/hooks/api/certificateProfiles/types";
import { certKeyAlgorithmToNameMap } from "@app/hooks/api/certificates/constants";
import type { CertKeyAlgorithm } from "@app/hooks/api/certificates/enums";
import type { TCertificate } from "@app/hooks/api/certificates/types";

import { useDebounced } from "../../access/org/use-debounced";
import { useProjectPermission } from "../../access/permissions";
import { errorMessage } from "../../access/toast";
import { AccessRestricted, labelledPermission, RESTRICTED } from "../../access/ui";
import { usePageSize } from "../../components/use-page-size";
import { useAppliedSearch, useSearchPending } from "../../components/use-search-pending";
import { useV4Adapter } from "../../data/adapters";
import { certificateHref, useGo, v4Path } from "../../links";
import {
  certificateName,
  CertificateStatusBadge,
  ExpiryBadge,
  shortDate,
  CertManagerNotSetUp,
  useCertManagerProjectId,
  useIsCertManagerAdmin
} from "../components/certificate";
import { ImportCertificatesSheet } from "../components/certificate-requests/import-sheet";
import {
  type CertificateRowAction,
  CertificateRowDialogs,
  CertificateRowMenu
} from "../components/certificate-row-menu";
import { certificatesToCsv } from "./csv-export";
import { enrollmentLabel, filterParams, inventoryFields } from "./inventory-filters";
import { type InventoryView, useInventoryViewBand } from "./inventory-views";
import { VIEW_ALGORITHM_FILTERS } from "./view-key-algorithms";

const routeId = v4Path("/organizations/$orgId/cert-manager/inventory");

const dateIn = (days: string) => {
  const date = new Date();
  date.setDate(date.getDate() + Number(days));
  return date.toISOString().split("T")[0];
};

type InventorySearch = {
  filterStatus?: string;
  filterEnrollmentType?: string;
  filterKeyAlgorithm?: string;
  filterCaId?: string;
  filterExpiresDays?: string;
  filterExpiresAfterDays?: string;
  viewId?: string;
};

const filtersFromSearch = (search: InventorySearch): FilterBarFilter[] => {
  const filters: FilterBarFilter[] = [];
  if (search.filterStatus) filters.push({ field: "status", values: [search.filterStatus] });
  if (search.filterEnrollmentType)
    filters.push({
      field: "enrollmentType",
      values: [search.filterEnrollmentType]
    });
  const viewAlgorithmFilter = VIEW_ALGORITHM_FILTERS[search.viewId ?? ""];
  if (search.filterKeyAlgorithm)
    filters.push({
      field: "keyAlgorithm",
      values: [search.filterKeyAlgorithm]
    });
  else if (viewAlgorithmFilter) filters.push(viewAlgorithmFilter);
  if (search.filterCaId) filters.push({ field: "caId", values: [search.filterCaId] });
  if (search.filterExpiresDays)
    filters.push({
      field: "notAfter",
      operator: "before",
      values: [dateIn(search.filterExpiresDays)]
    });
  if (search.filterExpiresAfterDays)
    filters.push({
      field: "notAfter",
      operator: "after",
      values: [dateIn(search.filterExpiresAfterDays)]
    });
  return filters;
};

const sortKeys: Record<string, string> = {
  expires: "notAfter",
  issued: "notBefore"
};

const optionalColumns = [
  { id: "serial", label: "Serial number" },
  { id: "enrollment", label: "Enrollment" },
  { id: "issued", label: "Issued" },
  { id: "profile", label: "Profile" },
  { id: "application", label: "Application" },
  { id: "algorithm", label: "Algorithm" },
  { id: "source", label: "Source" }
];

const defaultHiddenColumns = ["issued", "application", "algorithm", "source"];

const algorithmLabel = (algorithm?: string | null) =>
  (algorithm && certKeyAlgorithmToNameMap[algorithm as CertKeyAlgorithm]) || algorithm || "None";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const inventoryColumns = (
  orgId: string,
  go: ReturnType<typeof useGo>
): DataTableColumn<TCertificate>[] => [
  {
    id: "cn",
    header: "SAN / CN",
    primary: true,
    grow: true,
    minWidth: 160,
    text: (r) => certificateName(r),
    render: (r) => {
      const extra = (r.altNames?.split(",").filter(Boolean).length ?? 0) - 1;
      return (
        <Inline gap={8} align="center" wrap={false}>
          <RowLink link={go.link(certificateHref(orgId, r.id))}>
            {certificateName(r)}
            {extra > 0 && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "var(--cipher-space-8)",
                  marginInlineStart: "var(--cipher-space-8)",
                  verticalAlign: "middle"
                }}
              >
                <Badge size="sm" tone="outline">{`+${extra}`}</Badge>
              </span>
            )}
          </RowLink>
        </Inline>
      );
    }
  },
  {
    id: "serial",
    header: "Serial number",
    width: 128,
    text: (r) => r.serialNumber,
    render: (r) => <code>{`${r.serialNumber.slice(0, 5)}…${r.serialNumber.slice(-5)}`}</code>
  },
  {
    id: "enrollment",
    header: "Enrollment",
    width: 96,
    render: (r) => enrollmentLabel[r.enrollmentType as EnrollmentType] ?? r.enrollmentType ?? "None"
  },
  {
    id: "status",
    header: "Status",
    width: 112,
    render: (r) => <CertificateStatusBadge cert={r} />
  },
  {
    id: "issued",
    header: "Issued",
    sortable: true,
    width: 112,
    render: (r) => shortDate(r.notBefore)
  },
  {
    id: "expires",
    header: "Expires",
    sortable: true,
    width: 184,
    render: (r) => (
      <Inline gap={8} align="center" wrap={false}>
        {shortDate(r.notAfter)}
        <ExpiryBadge cert={r} />
      </Inline>
    )
  },
  {
    id: "ca",
    header: "CA",
    width: 176,
    text: (r) => r.caName ?? "",
    render: (r) => r.caName ?? "None"
  },
  {
    id: "profile",
    header: "Profile",
    width: 128,
    render: (r) => (r.profileName ? <code>{r.profileName}</code> : "None")
  },
  {
    id: "application",
    header: "Application",
    width: 160,
    text: (r) => r.applicationName ?? "",
    render: (r) => r.applicationName ?? "None"
  },
  {
    id: "algorithm",
    header: "Algorithm",
    width: 104,
    text: (r) => algorithmLabel(r.keyAlgorithm),
    render: (r) => algorithmLabel(r.keyAlgorithm)
  },
  {
    id: "source",
    header: "Source",
    width: 104,
    render: (r) => getCertSourceLabel(r.source ?? null)
  }
];

const inventoryDescription = (totals?: { expiringSoon: number; expired: number }) =>
  totals && (totals.expiringSoon || totals.expired)
    ? `Every certificate across your infrastructure. ${plural(totals.expiringSoon, "certificate expires", "certificates expire")} within 30 days and ${totals.expired} ${totals.expired === 1 ? "has" : "have"} expired.`
    : "Every certificate across your infrastructure.";

const sourceLine = (total: number, authorities: number) =>
  `${plural(total, "certificate", "certificates")} from ${plural(authorities, "certificate authority", "certificate authorities")}`;

const useInventoryAccess = (projectId: string) => {
  const { permission } = useProjectPermission(projectId);
  return {
    canImport: permission.can(
      ProjectPermissionCertificateActions.Import,
      ProjectPermissionSub.Certificates
    )
  };
};

const ColumnsMenu = ({
  hidden,
  total,
  onChange
}: {
  hidden: string[];
  total: number;
  onChange: (next: string[]) => void;
}) => {
  const shown = total - hidden.length;
  const summary = `Columns: ${shown} of ${total} shown`;
  const customized =
    hidden.length !== defaultHiddenColumns.length ||
    hidden.some((id) => !defaultHiddenColumns.includes(id));
  return (
    <DropdownMenu>
      <Tooltip content={summary} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="icon"
            icon="columns"
            iconOnly
            cornerBadge={customized ? <Count>{shown}</Count> : undefined}
          >
            {summary}
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Columns</DropdownMenuLabel>
        {optionalColumns.map((column) => (
          <DropdownMenuCheckboxItem
            key={column.id}
            checked={!hidden.includes(column.id)}
            onCheckedChange={(checked) =>
              onChange(checked ? hidden.filter((id) => id !== column.id) : [...hidden, column.id])
            }
          >
            {column.label}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

export const ExportCsvButton = ({ rows }: { rows: TCertificate[] }) => {
  const button = (
    <Button
      variant="outline"
      size="icon"
      icon="download"
      iconOnly
      disabledReason={rows.length ? undefined : "No certificates to export"}
      onClick={() =>
        FileSaver.saveAs(
          new Blob([certificatesToCsv(rows)], {
            type: "text/csv;charset=utf-8;"
          }),
          `certificates-export-${new Date().toISOString().split("T")[0]}.csv`
        )
      }
    >
      Export CSV
    </Button>
  );
  return rows.length ? (
    <Tooltip content="Export CSV" side="bottom">
      {button}
    </Tooltip>
  ) : (
    button
  );
};

const useApplicationField = (filters: FilterBarFilter[]) => {
  const applications = useV4Adapter("pkiApplications");
  const [search, setSearch] = useState("");
  const query = useDebounced(search.trim());
  const searchParams = { search: query || undefined, limit: 20 };
  const selectedIds = filters.find((filter) => filter.field === "applicationId")?.values ?? [];
  const results = applications.useApplications(searchParams);
  const { data: selected } = applications.useApplications(
    selectedIds.length ? { applicationIds: selectedIds, limit: 100 } : searchParams
  );
  const byId = new Map(
    [...(selected?.applications ?? []), ...(results.data?.applications ?? [])].map((app) => [
      app.id,
      app.name
    ])
  );
  return {
    options: [...byId].map(([value, label]) => ({ value, label })),
    onSearch: setSearch,
    loading: results.isPending
  };
};

const Inventory = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const search = useSearch({ from: routeId });
  const go = useGo();
  const certificates = useV4Adapter("certificates");
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<FilterBarFilter[]>(() => filtersFromSearch(search));
  const [hidden, setHidden] = useState<string[]>(defaultHiddenColumns);
  const hiddenSet = new Set(hidden);
  const columns = inventoryColumns(orgId, go);
  const [sort, setSort] = useState<{
    columnId: string;
    direction: "asc" | "desc";
  }>({
    columnId: "expires",
    direction: "asc"
  });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize, showPagination] = usePageSize("pkiCertificateInventoryTable", 25);
  const [importing, setImporting] = useState(false);
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [activeViewId, setActiveViewId] = useState<string | null>(
    search.viewId ?? "system-default"
  );
  const [action, setAction] = useState<CertificateRowAction>();

  const appliedQuery = useAppliedSearch(query.trim());
  const { data, isPending, error, isPlaceholderData } = certificates.useCertificates({
    projectId,
    offset: (page - 1) * pageSize,
    limit: pageSize,
    search: appliedQuery || undefined,
    ...filterParams(filters),
    includeDeleted: includeDeleted || undefined,
    sortBy: sortKeys[sort.columnId],
    sortOrder: sort.direction
  });
  const searchPending = useSearchPending(appliedQuery, isPlaceholderData);
  const { data: stats } = certificates.useDashboardStats(projectId);
  const { canImport } = useInventoryAccess(projectId);
  const { data: authorities = [] } = certificates.useCertificateAuthorities();
  const { data: profiles } = certificates.useCertificateProfiles({
    limit: 100
  });
  const applicationField = useApplicationField(filters);

  const rows = data?.certificates ?? [];
  const totalCount = data?.totalCount ?? 0;
  const total = stats?.totals.total ?? totalCount;
  const issuingCa = (cert: TCertificate) => authorities.find((ca) => ca.id === cert.caId);
  const open = (id: string) => go(certificateHref(orgId, id));
  const filtered = Boolean(query.trim()) || filters.some((filter) => filter.values.length > 0);
  const clear = () => {
    setQuery("");
    setFilters([]);
    setIncludeDeleted(false);
    setActiveViewId("system-default");
    setPage(1);
  };
  const applyView = (viewId: string | null, view: InventoryView) => {
    setActiveViewId(viewId);
    setFilters(view.filters);
    setIncludeDeleted(view.includeDeleted);
    setPage(1);
  };
  const band = useInventoryViewBand({
    projectId,
    activeViewId,
    current: { filters, includeDeleted },
    onSelect: applyView
  });
  return (
    <TooltipProvider>
      <Stack gap={24}>
        <PageHeader
          title="Inventory"
          description={inventoryDescription(stats?.totals)}
          actions={
            <Button
              variant="outline"
              icon="upload"
              disabledReason={canImport ? undefined : RESTRICTED}
              onClick={() => setImporting(true)}
            >
              Import
            </Button>
          }
        />
        {importing && <ImportCertificatesSheet onClose={() => setImporting(false)} />}
        <FilterBar
          label="Certificate filters"
          editor="batched"
          fields={inventoryFields(
            authorities,
            (profiles?.certificateProfiles ?? []).map((entry) => ({
              value: entry.id,
              label: entry.slug
            })),
            applicationField
          )}
          value={filters}
          onChange={(next) => {
            setFilters(next);
            setPage(1);
          }}
          {...band.bar}
          search={
            <Input
              icon="search"
              aria-label="Search certificates"
              placeholder="Search by SAN, CN, ID or serial number"
              slashShortcut
              value={query}
              pending={searchPending.search}
              onClear={() => {
                setQuery("");
                setPage(1);
              }}
              clearLabel="Clear search"
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(1);
              }}
            />
          }
          actions={
            <>
              <ColumnsMenu hidden={hidden} total={columns.length} onChange={setHidden} />
              <ExportCsvButton rows={rows} />
            </>
          }
        />
        {band.dialogs}
        <DataTable
          label="Certificates"
          rows={rows}
          loading={isPending && !error}
          refreshing={searchPending.results}
          columns={columns.filter((column) => !hiddenSet.has(column.id))}
          getRowId={(r) => r.id}
          rowLabel={(r) => certificateName(r)}
          rowActions={{
            renderMenu: (r) => (
              <CertificateRowMenu
                cert={r}
                ca={issuingCa(r)}
                projectId={projectId}
                onView={() => open(r.id)}
                onAction={(kind) => setAction({ kind, cert: r })}
              />
            )
          }}
          sort={sort}
          onSortChange={(next) => {
            setSort(next);
            setPage(1);
          }}
          empty={
            error ? (
              <EmptyState
                size="sm"
                icon="alert-c"
                title="Couldn't load certificates"
                description={errorMessage(error) ?? "Reload the page to try again."}
              />
            ) : (
              <NoResultsState
                filters={includeDeleted || filters.some((filter) => filter.values.length > 0)}
                onClear={clear}
              />
            )
          }
          persistentStatus={
            filtered
              ? `${totalCount} of ${plural(total, "certificate", "certificates")}`
              : sourceLine(total, authorities.length)
          }
          pagination={
            showPagination(totalCount) && (
              <Pagination
                label="Certificate pages"
                variant="compact"
                page={page}
                onPageChange={setPage}
                total={totalCount}
                pageSize={pageSize}
                pageSizeOptions={[25, 50, 100]}
                onPageSizeChange={(next) => {
                  setPageSize(next);
                  setPage(1);
                }}
              />
            )
          }
        />
      </Stack>
      {action && (
        <CertificateRowDialogs
          action={action}
          ca={issuingCa(action.cert)}
          projectId={projectId}
          onClose={() => setAction(undefined)}
        />
      )}
    </TooltipProvider>
  );
};

const InventoryGate = ({ orgId }: { orgId: string }) => {
  const { projectId, isPending } = useCertManagerProjectId(orgId);
  const admin = useIsCertManagerAdmin(projectId ?? "");
  if (isPending || admin.isPending) return <Loader size="page" label="Loading certificates" />;
  if (!projectId) return <CertManagerNotSetUp orgId={orgId} />;
  if (admin.error)
    return (
      <EmptyState
        icon="alert-c"
        title="Couldn't load your access"
        description={errorMessage(admin.error) ?? "Reload the page to try again."}
      />
    );
  if (!admin.isAdmin)
    return (
      <AccessRestricted missing={[labelledPermission("Admin role", "Certificate Management")]} />
    );
  return <Inventory orgId={orgId} projectId={projectId} />;
};

export const InventoryPage = () => {
  const { orgId } = useParams({ from: routeId });
  return (
    <>
      <PageTitle title="Inventory" />
      <InventoryGate orgId={orgId} />
    </>
  );
};
