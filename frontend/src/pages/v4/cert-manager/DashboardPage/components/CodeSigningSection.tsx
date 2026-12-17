import { useState } from "react";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { StatusText } from "@infisical/cipher/ui/text";
import { ToggleGroup, ToggleGroupItem } from "@infisical/cipher/ui/toggle-group";
import { useParams } from "@tanstack/react-router";

import { OrderByDirection } from "@app/hooks/api/generic/types";
import { MAX_SIGNING_ACTIVITY_SIGNERS } from "@app/hooks/api/signers/constants";
import {
  SigningActivityOrderBy,
  type TGetSigningActivityTrendDTO
} from "@app/hooks/api/signers/types";

import { useV4Adapter } from "../../../data/adapters";
import { orgHref, useGo } from "../../../links";
import { formatShare } from "./dashboard.utils";
import { TrendCard, type TrendSeries } from "./TrendCard";

type Range = TGetSigningActivityTrendDTO["range"];
type View = "status" | "signer";

type SignerRow = { id: string; name: string; failed: number; total: number; grouped?: number };

const OTHER_SERIES_KEY = "other";
const SIGNER_COLORS = [1, 2, 3, 4, 5, 6, 7].map((index) => `var(--chart-${index})`);

const sumBy = <T,>(items: T[], valueOf: (item: T) => number) =>
  items.reduce((sum, item) => sum + valueOf(item), 0);

export const CodeSigningSection = ({ projectId }: { projectId: string }) => {
  const { orgId } = useParams({ from: "/v4/organizations/$orgId" });
  const go = useGo();
  const adapter = useV4Adapter("certificates");
  const { data: signersData } = adapter.useSigners({ projectId, limit: 100 });
  const signers = signersData?.signers ?? [];
  const signerCount = signersData?.totalCount ?? 0;
  const [range, setRange] = useState<Range>("30d");
  const [view, setView] = useState<View>("signer");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [sort, setSort] = useState<{ columnId: string; direction: "asc" | "desc" }>({
    columnId: SigningActivityOrderBy.Total,
    direction: "desc"
  });
  const enabled = signerCount > 0;
  const signerIds = selectedIds.length ? selectedIds : undefined;

  const trend = adapter.useSigningActivityTrend({ range, signerIds }, { enabled });
  const allSigners = adapter.useSigningActivityBySigner(
    {
      projectId,
      range,
      orderBy: SigningActivityOrderBy.Total,
      orderDirection: OrderByDirection.DESC
    },
    { enabled }
  );
  const bySigner = adapter.useSigningActivityBySigner(
    {
      projectId,
      range,
      signerIds,
      orderBy: sort.columnId as SigningActivityOrderBy,
      orderDirection: sort.direction === "asc" ? OrderByDirection.ASC : OrderByDirection.DESC
    },
    { enabled }
  );

  if (!enabled) return null;

  const isSignerView = view === "signer";
  const totals = bySigner.data?.signerTotals ?? [];
  const chartedIds = Object.keys(bySigner.data?.periods[0]?.signerCounts ?? {});
  const signerRows: SignerRow[] = totals.map((signer) => ({
    id: signer.signerId,
    name: signer.signerName,
    failed: signer.failed,
    total: signer.success + signer.failed
  }));
  const charted = signerRows.filter((row) => chartedIds.includes(row.id));
  const folded = signerRows.filter((row) => !chartedIds.includes(row.id));
  const signerSeries: TrendSeries[] = [
    ...charted.map((row, index) => ({
      key: row.id,
      label: row.name,
      color: SIGNER_COLORS[index % SIGNER_COLORS.length]
    })),
    ...(folded.length
      ? [
          {
            key: OTHER_SERIES_KEY,
            label: `Other (${folded.length})`,
            color: "var(--cipher-text3)",
            dashed: true
          }
        ]
      : [])
  ];
  const signerData: { period: string }[] | undefined = bySigner.data?.periods.map(
    ({ period, signerCounts, otherCount }) => ({
      period,
      ...signerCounts,
      [OTHER_SERIES_KEY]: otherCount
    })
  );
  const tableRows: SignerRow[] = [
    ...charted,
    ...(folded.length
      ? [
          {
            id: OTHER_SERIES_KEY,
            name: `Other (${folded.length})`,
            failed: sumBy(folded, (row) => row.failed),
            total: sumBy(folded, (row) => row.total),
            grouped: folded.length
          }
        ]
      : [])
  ];
  const grandTotal = sumBy(tableRows, (row) => row.total);
  const activity = new Map(
    (allSigners.data?.signerTotals ?? []).map((signer) => [
      signer.signerId,
      signer.success + signer.failed
    ])
  );
  const isAtLimit = selectedIds.length >= MAX_SIGNING_ACTIVITY_SIGNERS;

  const columns: DataTableColumn<SignerRow>[] = [
    {
      id: "signer",
      header: "Signer",
      primary: true,
      grow: true,
      text: (row) => row.name,
      render: (row) =>
        row.grouped ? (
          row.name
        ) : (
          <RowLink link={go.link(orgHref(orgId, `/cert-manager/code-signing/${row.id}`))}>
            {row.name}
          </RowLink>
        ),
      footer: "Total"
    },
    {
      id: SigningActivityOrderBy.Failed,
      header: "Failed",
      align: "end",
      width: 96,
      sortable: true,
      text: (row) => row.failed.toLocaleString(),
      render: (row) =>
        row.failed > 0 ? (
          <StatusText tone="bad">{row.failed.toLocaleString()}</StatusText>
        ) : (
          row.failed.toLocaleString()
        ),
      footer: sumBy(tableRows, (row) => row.failed).toLocaleString()
    },
    {
      id: SigningActivityOrderBy.Total,
      header: "Total",
      align: "end",
      width: 96,
      sortable: true,
      text: (row) => row.total.toLocaleString(),
      render: (row) => row.total.toLocaleString(),
      footer: grandTotal.toLocaleString()
    },
    {
      id: "share",
      header: "Share",
      align: "end",
      width: 80,
      text: (row) => formatShare(row.total, grandTotal),
      render: (row) => formatShare(row.total, grandTotal)
    }
  ];

  const error = isSignerView ? bySigner.error : trend.error;
  let description = `Signing operations across ${signerCount} ${signerCount === 1 ? "signer" : "signers"}`;
  if (selectedIds.length === 1)
    description = `Signing operations for ${signers.find((signer) => signer.id === selectedIds[0])?.name ?? "1 signer"}`;
  else if (selectedIds.length > 1)
    description = `Signing operations for ${selectedIds.length} selected signers`;

  const controls = (
    <>
      <ToggleGroup
        type="single"
        value={view}
        aria-label="Group signing activity"
        onValueChange={(next) => next && setView(next as View)}
      >
        <ToggleGroupItem value="status">By status</ToggleGroupItem>
        <ToggleGroupItem value="signer">By signer</ToggleGroupItem>
      </ToggleGroup>
      <Combobox
        multiple
        label="Signers"
        placeholder="All signers"
        searchPlaceholder="Search signers"
        clearable
        clearLabel="Show all signers"
        value={selectedIds}
        onChange={setSelectedIds}
        footer={`Select up to ${MAX_SIGNING_ACTIVITY_SIGNERS} signers.`}
        options={signers.map((signer) => {
          const count = activity.get(signer.id) ?? 0;
          return {
            value: signer.id,
            label: signer.name,
            description: `${count.toLocaleString()} ${count === 1 ? "operation" : "operations"}`,
            disabledReason:
              isAtLimit && !selectedIds.includes(signer.id)
                ? `You can compare up to ${MAX_SIGNING_ACTIVITY_SIGNERS} signers`
                : undefined
          };
        })}
      />
    </>
  );

  if (error)
    return (
      <TrendCard
        title="Code signing activity"
        hint={`${description}.`}
        data={[]}
        range={range}
        onRangeChange={(next) => setRange(next as Range)}
        emptyTitle="Couldn't load signing activity"
        series={[]}
        controls={controls}
      />
    );

  return (
    <TrendCard<{ period: string }>
      title="Code signing activity"
      hint={`${description}.`}
      data={isSignerView ? signerData : trend.data}
      range={range}
      onRangeChange={(next) => setRange(next as Range)}
      emptyTitle="No signing operations in this period"
      series={
        isSignerView
          ? signerSeries
          : [
              { key: "success", label: "Success", color: "var(--cipher-ok)" },
              { key: "failed", label: "Failed", color: "var(--cipher-bad)", dashed: true }
            ]
      }
      controls={controls}
      details={
        isSignerView ? (
          <DataTable
            label="Signing activity by signer"
            rows={tableRows}
            columns={columns}
            getRowId={(row) => row.id}
            rowLabel={(row) => row.name}
            sort={sort}
            onSortChange={setSort}
            ghost={false}
            empty={<EmptyState size="sm" icon="pen-nib" title="No signing operations" />}
          />
        ) : undefined
      }
    />
  );
};
