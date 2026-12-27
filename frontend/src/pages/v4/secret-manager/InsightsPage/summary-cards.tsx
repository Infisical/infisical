import { type Ref, useRef, useState } from "react";
import { useIsMobile } from "@infisical/cipher/hooks/use-mobile";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { Popover, PopoverContent, PopoverTrigger } from "@infisical/cipher/ui/popover";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { StatCard } from "@infisical/cipher/ui/stat-card";
import { StatusText } from "@infisical/cipher/ui/text";

import { useV4Adapter } from "../../data/adapters";
import { fromNow, overviewLink } from "./insights.utils";

const STALE_PAGE_SIZE = 10;

type Row = {
  id: string;
  name: string;
  environment: string;
  secretPath: string;
  status: { tone: "bad" | "warn" | "info"; label: string } | { tone: "muted"; label: string };
  filterBy: "rotation" | "secret";
};

const ViewTable = ({
  label,
  rows,
  orgId,
  projectId,
  statusHeader,
  emptyTitle,
  pagination,
  containerRef
}: {
  label: string;
  rows: Row[];
  orgId: string;
  projectId: string;
  statusHeader: string;
  emptyTitle: string;
  pagination?: React.ReactNode;
  containerRef?: Ref<HTMLDivElement>;
}) => {
  const mobile = useIsMobile();
  const columns: DataTableColumn<Row>[] = [
    {
      id: "name",
      header: "Name",
      primary: mobile,
      wrap: mobile,
      grow: true,
      mono: rows[0]?.filterBy === "secret",
      text: (row) => row.name,
      render: (row) => (
        <RowLink
          link={overviewLink(orgId, projectId, {
            search: row.name,
            environments: [row.environment],
            filterBy: row.filterBy
          })}
        >
          {row.name}
        </RowLink>
      )
    },
    {
      id: "environment",
      header: "Env",
      width: 96,
      text: (row) => row.environment,
      render: (row) => row.environment
    },
    {
      id: "path",
      header: "Path",
      width: 128,
      wrap: mobile,
      mono: true,
      text: (row) => row.secretPath,
      render: (row) => row.secretPath
    },
    {
      id: "status",
      header: statusHeader,
      width: 168,
      text: (row) => row.status.label,
      render: (row) =>
        row.status.tone === "muted" ? (
          <span>{row.status.label}</span>
        ) : (
          <Badge tone={row.status.tone}>{row.status.label}</Badge>
        )
    }
  ];
  return (
    <DataTable
      label={label}
      rows={rows}
      columns={columns}
      height={mobile ? undefined : 320}
      stackBelow={mobile ? 768 : undefined}
      ghost={mobile ? false : undefined}
      getRowId={(row) => row.id}
      rowLabel={(row) => row.name}
      empty={<EmptyState size="sm" icon="check-c" title={emptyTitle} />}
      pagination={pagination}
      containerRef={containerRef}
    />
  );
};

const SummaryCard = ({
  label,
  value,
  icon,
  tone,
  note,
  alert,
  children
}: {
  label: string;
  value: number;
  icon: "sync" | "bell" | "clock";
  tone?: "warn" | "bad";
  note: string;
  alert?: string;
  children: React.ReactNode;
}) => {
  return (
    <StatCard
      label={label}
      value={value.toLocaleString()}
      icon={icon}
      tone={tone}
      note={
        <Stack gap={12} align="start">
          <Inline gap={8} align="center">
            <span>{note}</span>
            {alert && <StatusText tone="bad">{alert}</StatusText>}
          </Inline>
          <Popover mobile="drawer" mobileTitle={label}>
            <PopoverTrigger asChild>
              <Button variant="outline" size="sm">
                View
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" style={{ width: "min(720px, calc(100vw - 32px))" }}>
              {children}
            </PopoverContent>
          </Popover>
        </Stack>
      }
    />
  );
};

export const InsightsSummaryCards = ({
  orgId,
  projectId
}: {
  orgId: string;
  projectId: string;
}) => {
  const [stalePage, setStalePage] = useState(1);
  const staleTable = useRef<HTMLDivElement>(null);
  const changeStalePage = (page: number) => {
    setStalePage(page);
    staleTable.current?.closest("[data-slot=sheet-scroll]")?.scrollTo({ top: 0 });
  };
  const { data, isPending } = useV4Adapter("secretInsights").useSummary({
    projectId,
    staleSecretsOffset: (stalePage - 1) * STALE_PAGE_SIZE,
    staleSecretsLimit: STALE_PAGE_SIZE
  });

  if (isPending || !data)
    return (
      <Grid gap={16}>
        <StatCard label="Upcoming Rotations" value="" loading />
        <StatCard label="Upcoming Reminders" value="" loading />
        <StatCard label="Stale Secrets" value="" loading />
      </Grid>
    );

  const { upcomingRotations, failedRotations, upcomingReminders, overdueReminders, staleSecrets } =
    data;
  const totalStale = data.totalStaleCount ?? staleSecrets.length;

  const rotationRows: Row[] = [
    ...failedRotations.map((item, index) => ({
      id: `failed-${index}`,
      name: item.name,
      environment: item.environment,
      secretPath: item.secretPath,
      status: {
        tone: "bad" as const,
        label: item.nextRotationAt ? `Retries ${fromNow(item.nextRotationAt)}` : "Failed"
      },
      filterBy: "rotation" as const
    })),
    ...upcomingRotations.map((item, index) => ({
      id: `upcoming-${index}`,
      name: item.name,
      environment: item.environment,
      secretPath: item.secretPath,
      status: {
        tone: "info" as const,
        label: item.nextRotationAt ? fromNow(item.nextRotationAt) : "Scheduled"
      },
      filterBy: "rotation" as const
    }))
  ];

  const reminderRows: Row[] = [
    ...overdueReminders.map((item, index) => ({
      item,
      id: `overdue-${index}`,
      tone: "bad" as const
    })),
    ...upcomingReminders.map((item, index) => ({
      item,
      id: `upcoming-${index}`,
      tone: "warn" as const
    }))
  ].map(({ item, id, tone }) => ({
    id,
    name: item.secretKey,
    environment: item.environment,
    secretPath: item.secretPath,
    status: { tone, label: fromNow(item.nextReminderDate) },
    filterBy: "secret"
  }));

  const staleRows: Row[] = staleSecrets.map((item) => ({
    id: `${item.key}-${item.environment}-${item.secretPath}`,
    name: item.key,
    environment: item.environment,
    secretPath: item.secretPath,
    status: { tone: "muted", label: fromNow(item.updatedAt) },
    filterBy: "secret"
  }));

  return (
    <Grid gap={16}>
      <SummaryCard
        label="Upcoming Rotations"
        value={upcomingRotations.length}
        icon="sync"
        tone={failedRotations.length ? "bad" : undefined}
        note="Next 7 days"
        alert={
          failedRotations.length ? `${failedRotations.length.toLocaleString()} failed` : undefined
        }
      >
        <ViewTable
          label="Rotations"
          rows={rotationRows}
          orgId={orgId}
          projectId={projectId}
          statusHeader="Status"
          emptyTitle="No rotations due in the next 7 days"
        />
      </SummaryCard>
      <SummaryCard
        label="Upcoming Reminders"
        value={upcomingReminders.length}
        icon="bell"
        tone={overdueReminders.length ? "bad" : undefined}
        note="Next 7 days"
        alert={
          overdueReminders.length
            ? `${overdueReminders.length.toLocaleString()} overdue`
            : undefined
        }
      >
        <ViewTable
          label="Reminders"
          rows={reminderRows}
          orgId={orgId}
          projectId={projectId}
          statusHeader="Due"
          emptyTitle="No reminders due in the next 7 days"
        />
      </SummaryCard>
      <SummaryCard
        label="Stale Secrets"
        value={totalStale}
        icon="clock"
        tone={totalStale ? "warn" : undefined}
        note="Unchanged for 90 days"
      >
        <ViewTable
          label="Stale secrets"
          rows={staleRows}
          orgId={orgId}
          projectId={projectId}
          statusHeader="Last Modified"
          emptyTitle="No stale secrets"
          containerRef={staleTable}
          pagination={
            totalStale > STALE_PAGE_SIZE ? (
              <Pagination
                label="Stale secret pages"
                variant="compact"
                page={stalePage}
                onPageChange={changeStalePage}
                total={totalStale}
                pageSize={STALE_PAGE_SIZE}
              />
            ) : undefined
          }
        />
      </SummaryCard>
    </Grid>
  );
};
