import { Grid } from "@infisical/cipher/ui/layout";
import { StatCard, type StatCardProps } from "@infisical/cipher/ui/stat-card";
import { useParams } from "@tanstack/react-router";
import { BanIcon } from "lucide-react";

import type { TDashboardStats } from "@app/hooks/api/certificates/types";

import type { TCertStatusHistory } from "../../../data/certificates/status-history.mock";
import { v4Path } from "../../../links";
import { formatShare, type InventoryFilters } from "./dashboard.utils";
import { HalftoneSparkline } from "./HalftoneSparkline";

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 2 });

const formatValue = (value: number) =>
  value < 1_000_000 ? (
    value.toLocaleString()
  ) : (
    <span title={value.toLocaleString()}>{compact.format(value)}</span>
  );

const inventory = v4Path("/organizations/$orgId/cert-manager/inventory");

type StatusKey = keyof TDashboardStats["totals"] & keyof TCertStatusHistory["periods"][number];

const metrics: {
  key: StatusKey;
  label: string;
  icon: StatCardProps["icon"];
  tone?: StatCardProps["tone"];
  color: string;
  filters?: InventoryFilters;
}[] = [
  {
    key: "total",
    label: "Total certificates",
    icon: "cert",
    color: "var(--cipher-hue-icon, var(--chart-1))"
  },
  {
    key: "active",
    label: "Active",
    icon: "check-c",
    tone: "ok",
    color: "var(--cipher-ok)",
    filters: { filterStatus: "active" }
  },
  {
    key: "expiringSoon",
    label: "Expiring soon",
    icon: "clock",
    tone: "warn",
    color: "var(--cipher-warn)",
    filters: { filterStatus: "active", filterExpiresDays: "30" }
  },
  {
    key: "expired",
    label: "Expired",
    icon: "alert-c",
    tone: "bad",
    color: "var(--cipher-bad)",
    filters: { filterStatus: "expired" }
  },
  {
    key: "revoked",
    label: "Revoked",
    icon: BanIcon,
    color: "var(--cipher-text2)",
    filters: { filterStatus: "revoked" }
  }
];

export const StatusBandLoading = () => (
  <Grid gap={16}>
    {metrics.map((metric) => (
      <StatCard key={metric.key} label={metric.label} value="" loading />
    ))}
  </Grid>
);

export const StatusBand = ({
  stats,
  history,
  issuedThisWeek
}: {
  stats: TDashboardStats;
  history?: TCertStatusHistory;
  issuedThisWeek?: number;
}) => {
  const { orgId } = useParams({ from: "/v4/organizations/$orgId" });
  const { total } = stats.totals;
  return (
    <Grid gap={16}>
      {metrics.map((metric) => {
        const value = stats.totals[metric.key];
        const series = history?.periods.map((period) => period[metric.key]);
        const isTotal = metric.key === "total";
        return (
          <StatCard
            key={metric.key}
            label={metric.label}
            value={formatValue(value)}
            icon={metric.icon}
            tone={value > 0 ? metric.tone : undefined}
            link={{ to: inventory, params: { orgId }, search: metric.filters }}
            delta={isTotal && issuedThisWeek ? `+${issuedThisWeek.toLocaleString()}` : undefined}
            trend={isTotal && issuedThisWeek ? "up" : "flat"}
            note={
              total > 0 &&
              (isTotal
                ? issuedThisWeek !== undefined &&
                  (issuedThisWeek ? "issued in 7 days" : "None issued in 7 days")
                : `${formatShare(value, total)} of total`)
            }
            chart={
              series?.some((point) => point > 0) ? (
                <HalftoneSparkline
                  data={series}
                  label={`${metric.label} over 30 days`}
                  color={metric.color}
                />
              ) : undefined
            }
            chartPlacement="bleed"
          />
        );
      })}
    </Grid>
  );
};
