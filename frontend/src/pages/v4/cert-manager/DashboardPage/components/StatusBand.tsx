import { StatCard, type StatCardProps, StatGroup } from "@infisical/cipher/ui/stat-card";
import { StatCardChart, type StatCardChartProps } from "@infisical/cipher/ui/stat-card-chart";
import { useParams } from "@tanstack/react-router";
import { BanIcon } from "lucide-react";

import type { TDashboardStats } from "@app/hooks/api/certificates/types";

import type { TCertStatusHistory } from "../../../data/certificates/status-history.mock";
import { v4Path } from "../../../links";
import { formatShare, type InventoryFilters } from "./dashboard.utils";

const inventory = v4Path("/organizations/$orgId/cert-manager/inventory");

type StatusKey = keyof TDashboardStats["totals"] & keyof TCertStatusHistory["periods"][number];

const metrics: {
  key: StatusKey;
  label: string;
  icon: StatCardProps["icon"];
  tone?: StatCardProps["tone"];
  chartTone: NonNullable<StatCardChartProps["tone"]>;
  filters?: InventoryFilters;
}[] = [
  {
    key: "total",
    label: "Total certificates",
    icon: "cert",
    chartTone: "hue"
  },
  {
    key: "active",
    label: "Active",
    icon: "check-c",
    tone: "ok",
    chartTone: "ok",
    filters: { filterStatus: "active" }
  },
  {
    key: "expiringSoon",
    label: "Expiring soon",
    icon: "clock",
    tone: "warn",
    chartTone: "warn",
    filters: { filterStatus: "active", filterExpiresDays: "30" }
  },
  {
    key: "expired",
    label: "Expired",
    icon: "alert-c",
    tone: "bad",
    chartTone: "bad",
    filters: { filterStatus: "expired" }
  },
  {
    key: "revoked",
    label: "Revoked",
    icon: BanIcon,
    chartTone: "neutral",
    filters: { filterStatus: "revoked" }
  }
];

export const StatusBandLoading = () => (
  <StatGroup>
    {metrics.map((metric) => (
      <StatCard key={metric.key} label={metric.label} value="" loading />
    ))}
  </StatGroup>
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
    <StatGroup>
      {metrics.map((metric) => {
        const value = stats.totals[metric.key];
        const series = history?.periods.map((period) => period[metric.key]);
        const isTotal = metric.key === "total";
        return (
          <StatCard
            key={metric.key}
            label={metric.label}
            value={value}
            format={value < 1_000_000 ? "full" : "compact"}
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
                <StatCardChart
                  data={series}
                  label={`${metric.label} over 30 days`}
                  tone={metric.chartTone}
                  fill="halftone"
                  domain="fit"
                />
              ) : undefined
            }
            chartPlacement="bleed"
          />
        );
      })}
    </StatGroup>
  );
};
