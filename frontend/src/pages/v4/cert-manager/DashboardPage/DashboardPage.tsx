import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from "@infisical/cipher/ui/collapsible";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Loader } from "@infisical/cipher/ui/loader";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Heading } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { Navigate, useParams } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionCertificateActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { useLocalStorageState } from "@app/hooks";
import { certKeyAlgorithmToNameMap, isPqcAlgorithm } from "@app/hooks/api/certificates/constants";
import type { TDashboardDistribution, TDashboardStats } from "@app/hooks/api/certificates/types";

import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { CertManagerNotSetUp, useCertManagerProjectId } from "../components/certificate";
import { AlgorithmReadiness } from "./components/AlgorithmReadiness";
import { AttentionList } from "./components/AttentionList";
import { CodeSigningSection } from "./components/CodeSigningSection";
import {
  type InventoryFilters,
  MAX_DONUT_SEGMENTS,
  otherColor,
  palette
} from "./components/dashboard.utils";
import { DonutCard, type DonutSlice } from "./components/DonutCard";
import { InventoryCard } from "./components/InventoryCard";
import { TrendCard } from "./components/TrendCard";
import { ValidityReadinessSection } from "./components/ValidityReadinessSection";

const foldTail = (
  data: TDashboardDistribution[],
  format: (label: string) => string,
  filtersOf: (entry: TDashboardDistribution) => InventoryFilters | undefined
): DonutSlice[] => {
  const sorted = data.filter((entry) => entry.count > 0).sort((a, b) => b.count - a.count);
  const head =
    sorted.length <= MAX_DONUT_SEGMENTS ? sorted : sorted.slice(0, MAX_DONUT_SEGMENTS - 1);
  const tail = sorted.slice(head.length);
  const slices: DonutSlice[] = head.map((entry, index) => ({
    label: format(entry.label),
    count: entry.count,
    color: palette[index % palette.length],
    filters: filtersOf(entry)
  }));
  if (!tail.length) return slices;
  return [
    ...slices,
    {
      label: "Other",
      hint: `${tail.length} more`,
      count: tail.reduce((sum, entry) => sum + entry.count, 0),
      color: otherColor
    }
  ];
};

const algorithmName = (label: string) =>
  (certKeyAlgorithmToNameMap as Record<string, string>)[label] ?? label.replace(/_/g, " ");

const expirationSlices = (stats: TDashboardStats): DonutSlice[] => {
  const count = (buckets: string[]) => {
    const wanted = new Set(buckets);
    return stats.expirationBuckets
      .filter((entry) => wanted.has(entry.bucket))
      .reduce((sum, entry) => sum + entry.count, 0);
  };
  return [
    {
      label: "Under 7 days",
      count: count(["expired", "0-7d"]),
      color: "var(--cipher-bad)",
      filters: { filterExpiresDays: "7" }
    },
    {
      label: "7 to 30 days",
      count: count(["8-30d"]),
      color: "var(--cipher-warn)",
      filters: { filterExpiresAfterDays: "7", filterExpiresDays: "30" }
    },
    {
      label: "Over 30 days",
      count: count(["31-60d", "61-90d", "90d+"]),
      color: "var(--cipher-ok)",
      filters: { filterExpiresAfterDays: "30" }
    }
  ];
};

const pqcSlices = (stats: TDashboardStats): DonutSlice[] => {
  const sum = (pqc: boolean) =>
    stats.distributions.byAlgorithm
      .filter((entry) => isPqcAlgorithm(entry.label) === pqc)
      .reduce((total, entry) => total + entry.count, 0);
  return [
    {
      label: "PQC-ready",
      count: sum(true),
      color: "var(--cipher-ok)",
      filters: { viewId: "system-pqc" }
    },
    {
      label: "Classical",
      count: sum(false),
      color: "var(--chart-2)",
      filters: { viewId: "system-non-pqc" }
    }
  ];
};

const BreakdownSection = ({ stats, projectId }: { stats: TDashboardStats; projectId: string }) => {
  const adapter = useV4Adapter("certificates");
  const [pqcTrendRange, setPqcTrendRange] = useState("30d");
  const { data: pqcTrend } = adapter.usePqcTrend(projectId, pqcTrendRange);
  const [isBreakdownOpen, setIsBreakdownOpen] = useLocalStorageState(
    "certManagerDashboardBreakdownOpen",
    true
  );
  return (
    <Collapsible open={isBreakdownOpen} onOpenChange={setIsBreakdownOpen}>
      <Stack gap={16}>
        <Inline gap={12} justify="between">
          <Heading level={2}>Breakdown</Heading>
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              iconRight={isBreakdownOpen ? "chev-down" : "chev-right"}
              aria-label={isBreakdownOpen ? "Hide breakdown" : "Show breakdown"}
            >
              {isBreakdownOpen ? "Hide" : "Show"}
            </Button>
          </CollapsibleTrigger>
        </Inline>
        <CollapsibleContent>
          <Stack gap={32}>
            <Stack gap={16}>
              <Heading level={3} size="subsection">
                Distribution
              </Heading>
              <Grid gap={16} columns={2}>
                <DonutCard
                  title="By enrollment method"
                  slices={foldTail(
                    stats.distributions.byEnrollmentMethod,
                    (label) => (label === "Other" ? label : label.toUpperCase()),
                    (entry) =>
                      entry.label === "Other" ? undefined : { filterEnrollmentType: entry.label }
                  )}
                />
                <DonutCard
                  title="By algorithm"
                  slices={foldTail(stats.distributions.byAlgorithm, algorithmName, (entry) =>
                    entry.label === "Unknown" ? undefined : { filterKeyAlgorithm: entry.label }
                  )}
                />
                <DonutCard
                  title="By issuing CA"
                  slices={foldTail(
                    stats.distributions.byCA,
                    (label) => label,
                    (entry) => (entry.id ? { filterCaId: entry.id } : undefined)
                  )}
                />
                <DonutCard
                  title="By time to expiry"
                  emptyTitle="No expiration data"
                  slices={expirationSlices(stats)}
                />
              </Grid>
            </Stack>
            <ValidityReadinessSection stats={stats} projectId={projectId} />
            {stats.totals.total > 0 && (
              <Stack gap={16}>
                <Heading level={3} size="subsection">
                  Post-quantum readiness
                </Heading>
                <Grid gap={16} columns={2}>
                  <DonutCard title="PQC readiness" slices={pqcSlices(stats)}>
                    <AlgorithmReadiness stats={stats} />
                  </DonutCard>
                  <TrendCard
                    title="PQC adoption"
                    data={pqcTrend?.periods}
                    range={pqcTrendRange}
                    onRangeChange={setPqcTrendRange}
                    emptyTitle="No certificates issued in this period"
                    series={[
                      { key: "pqc", label: "PQC-ready", color: "var(--cipher-ok)" },
                      {
                        key: "nonPqc",
                        label: "Classical",
                        color: "var(--chart-2)",
                        dashed: true
                      }
                    ]}
                  />
                </Grid>
              </Stack>
            )}
            <CodeSigningSection projectId={projectId} />
          </Stack>
        </CollapsibleContent>
      </Stack>
    </Collapsible>
  );
};

const Dashboard = () => {
  const { orgId } = useParams({ from: "/v4/organizations/$orgId/cert-manager/overview" });
  const adapter = useV4Adapter("certificates");
  const { projectId, isPending: isProjectPending } = useCertManagerProjectId(orgId);
  const id = projectId ?? "";
  const [trendRange, setTrendRange] = useState("30d");
  const access = adapter.useProjectPermission({ projectId: id });
  const {
    data: stats,
    isPending: isStatsPending,
    error: statsError
  } = adapter.useDashboardStats(id);
  const { data: trend } = adapter.useActivityTrend(id, trendRange);

  if (isProjectPending) return <Loader size="page" label="Loading dashboard" />;
  if (!projectId) return <CertManagerNotSetUp orgId={orgId} />;
  if (access.isPending) return <Loader size="page" label="Loading dashboard" />;

  const isAdmin = access.data?.memberships.some((membership) =>
    membership.roles.some((role) => role.role === "admin")
  );
  if (!isAdmin)
    return (
      <Navigate
        replace
        to={v4Path("/organizations/$orgId/cert-manager/applications")}
        params={{ orgId }}
      />
    );

  const canRead = access.data?.permission.can(
    ProjectPermissionCertificateActions.Read,
    ProjectPermissionSub.Certificates
  );

  let body;
  if (!canRead)
    body = (
      <EmptyState
        icon="lock"
        title="You don't have access to certificates"
        description="Ask a project admin for permission to read certificates."
      />
    );
  else if (statsError)
    body = (
      <EmptyState
        icon="alert"
        title="Certificate stats didn't load"
        description="Reload the page to try again."
      />
    );
  else if (isStatsPending || !stats)
    body = (
      <Stack gap={32} role="status" aria-label="Loading certificate stats">
        <Skeleton height={56} />
        <Stack gap={16}>
          <Heading level={2}>Inventory health</Heading>
          <Grid gap={16} columns="1:2">
            <Skeleton height={256} />
            <Skeleton height={256} />
          </Grid>
        </Stack>
      </Stack>
    );
  else
    body = (
      <Stack gap={32}>
        <AttentionList stats={stats} />
        <Stack gap={16}>
          <Heading level={2}>Inventory health</Heading>
          <Grid gap={16} columns="1:2">
            <InventoryCard stats={stats} />
            <TrendCard
              title="Certificate activity"
              data={trend?.periods}
              range={trendRange}
              onRangeChange={setTrendRange}
              emptyTitle="No activity in this period"
              series={[
                { key: "issued", label: "Issued", color: "var(--chart-1)" },
                { key: "expired", label: "Expired", color: "var(--cipher-bad)", dashed: true },
                { key: "revoked", label: "Revoked", color: "var(--chart-2)", dashed: true },
                { key: "renewed", label: "Renewed", color: "var(--cipher-ok)" }
              ]}
            />
          </Grid>
        </Stack>
        <BreakdownSection stats={stats} projectId={projectId} />
      </Stack>
    );

  return (
    <TooltipProvider>
      <Stack gap={24}>
        <PageHeader title="Dashboard" />
        {body}
      </Stack>
    </TooltipProvider>
  );
};

export const DashboardPage = () => (
  <>
    <PageTitle title="Certificate dashboard" />
    <Dashboard />
  </>
);
