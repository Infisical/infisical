import { Badge } from "@infisical/cipher/ui/badge";
import { Card } from "@infisical/cipher/ui/card";
import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent
} from "@infisical/cipher/ui/chart";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Heading, Meta, SmallText } from "@infisical/cipher/ui/text";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  LabelList,
  ReferenceLine,
  XAxis,
  YAxis
} from "recharts";

import type { TDashboardStats } from "@app/hooks/api/certificates/types";

import { useV4Adapter } from "../../../data/adapters";
import { formatAxisCount } from "./dashboard.utils";
import { DonutCard } from "./DonutCard";

const phases = [
  {
    date: new Date("2026-03-15"),
    maxDays: 200,
    description: "Max validity reduced to 200 days",
    within: ["100-199d", "48-99d", "<=47d"]
  },
  {
    date: new Date("2027-03-15"),
    maxDays: 100,
    description: "Max validity reduced to 100 days",
    within: ["48-99d", "<=47d"]
  },
  {
    date: new Date("2029-03-15"),
    maxDays: 47,
    description: "Max validity reduced to 47 days",
    within: ["<=47d"]
  }
];

const shortMonth = (date: Date) =>
  date.toLocaleDateString("en-US", { month: "short", year: "numeric" });

const validityBuckets = [
  {
    bucket: ">=200d",
    label: "200 days or more",
    hint: "Non-compliant (exceeds current limit)",
    color: "var(--cipher-bad)"
  },
  {
    bucket: "100-199d",
    label: "100 to 199 days",
    hint: "Compliant until Mar 2027",
    color: "var(--cipher-warn)"
  },
  {
    bucket: "48-99d",
    label: "48 to 99 days",
    hint: "Compliant until Mar 2029",
    color: "var(--cipher-info)"
  },
  { bucket: "<=47d", label: "47 days or less", hint: "Fully compliant", color: "var(--cipher-ok)" }
];

const renewalConfig = {
  renewals: { label: "Renewals per year", color: "var(--chart-2)" }
} satisfies ChartConfig;

const complianceConfig = {
  within: { label: "Within the limit", color: "var(--cipher-ok)" },
  over: { label: "Over the limit", color: "var(--cipher-bad)" }
} satisfies ChartConfig;

const renewedConfig = {
  renewed: { label: "Renewed", color: "var(--cipher-ok)" }
} satisfies ChartConfig;

const monthLabel = (period: string) => {
  const [year, month] = period.split("-").map(Number);
  return new Date(year, month - 1).toLocaleDateString("en-US", { month: "short" });
};

const axisTick = { fill: "var(--cipher-text2)", style: { fill: "var(--cipher-text2)" } };

const MandateDeadlines = ({
  buckets,
  activeCerts
}: {
  buckets: Map<string, number>;
  activeCerts: number;
}) => {
  const now = Date.now();
  const dated = phases.map((phase) => ({
    ...phase,
    daysUntil: Math.ceil((phase.date.getTime() - now) / 864e5)
  }));
  const upcoming = dated.filter((phase) => phase.daysUntil > 0);
  const current = dated.filter((phase) => phase.daysUntil <= 0).at(-1);
  const readiness = [...(current ? [current] : []), ...upcoming].map((phase) => {
    const within = phase.within.reduce((sum, bucket) => sum + (buckets.get(bucket) ?? 0), 0);
    return {
      label: phase === current ? "Today" : shortMonth(phase.date),
      within,
      over: activeCerts - within
    };
  });
  return (
    <Card variant="framed" title="CA/B Forum mandate deadlines">
      <Stack gap={24}>
        <Stack gap={16}>
          {upcoming.map((phase) => (
            <Inline key={phase.maxDays} gap={12} justify="between" wrap={false}>
              <Stack gap={4}>
                <Inline gap={8} align="end">
                  <Heading level={3} size="subsection">{`${phase.daysUntil} days`}</Heading>
                  {phase.daysUntil <= 90 && <Badge tone="warn">Soon</Badge>}
                </Inline>
                <Meta>{phase.description}</Meta>
              </Stack>
              <SmallText>
                {phase.date.toLocaleDateString("en-US", {
                  month: "short",
                  day: "numeric",
                  year: "numeric"
                })}
              </SmallText>
            </Inline>
          ))}
        </Stack>
        <Stack gap={8}>
          <Meta
            mono={false}
          >{`Of ${activeCerts.toLocaleString()} TLS certificates, how many fit each limit`}</Meta>
          <ChartContainer
            config={complianceConfig}
            className="aspect-auto h-28 w-full"
            initialDimension={{ width: 320, height: 112 }}
          >
            <BarChart
              accessibilityLayer
              layout="vertical"
              data={readiness}
              margin={{ top: 0, right: 8, bottom: 0, left: 0 }}
              barCategoryGap={8}
            >
              <XAxis type="number" hide domain={[0, activeCerts]} />
              <YAxis
                type="category"
                dataKey="label"
                width={72}
                tickLine={false}
                axisLine={false}
                tick={axisTick}
              />
              <ChartTooltip content={<ChartTooltipContent />} />
              <Bar
                dataKey="within"
                stackId="limit"
                fill="var(--color-within)"
                isAnimationActive={false}
              >
                <LabelList
                  dataKey="within"
                  position="insideLeft"
                  fill="var(--cipher-black)"
                  formatter={(value) => Number(value).toLocaleString()}
                />
              </Bar>
              <Bar
                dataKey="over"
                stackId="limit"
                fill="var(--color-over)"
                isAnimationActive={false}
              />
            </BarChart>
          </ChartContainer>
        </Stack>
      </Stack>
    </Card>
  );
};

const RenewalHistory = ({
  projectId,
  allActiveCerts
}: {
  projectId: string;
  allActiveCerts: number;
}) => {
  const { data: trend } = useV4Adapter("certificates").useActivityTrend(projectId, "6m");
  const periods = trend?.periods ?? [];
  if (!periods.some((period) => period.renewed > 0)) return null;
  const neededPerMonth = Math.ceil((allActiveCerts * 365) / 12 / 47);
  return (
    <Stack gap={8}>
      <Meta mono={false}>
        {`Renewed per month, all certificates. The dashed line is the 47-day pace for ${allActiveCerts.toLocaleString()} active certificates, ${neededPerMonth.toLocaleString()} a month.`}
      </Meta>
      <ChartContainer
        config={renewedConfig}
        className="aspect-auto h-24 w-full"
        initialDimension={{ width: 320, height: 96 }}
      >
        <BarChart
          accessibilityLayer
          data={periods}
          margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
        >
          <XAxis
            dataKey="period"
            tickFormatter={monthLabel}
            tickLine={false}
            axisLine={false}
            minTickGap={16}
            tick={axisTick}
          />
          <YAxis
            width={36}
            allowDecimals={false}
            tickLine={false}
            axisLine={false}
            tick={axisTick}
            tickFormatter={formatAxisCount}
          />
          <ChartTooltip
            content={
              <ChartTooltipContent labelFormatter={(period) => monthLabel(String(period))} />
            }
          />
          <Bar
            dataKey="renewed"
            fill="var(--color-renewed)"
            maxBarSize={16}
            isAnimationActive={false}
          />
          <ReferenceLine
            y={neededPerMonth}
            stroke="var(--cipher-text2)"
            strokeDasharray="4 2"
            ifOverflow="extendDomain"
          />
        </BarChart>
      </ChartContainer>
    </Stack>
  );
};

const ProjectedRenewals = ({
  projectId,
  activeCerts,
  allActiveCerts
}: {
  projectId: string;
  activeCerts: number;
  allActiveCerts: number;
}) => {
  const data = [
    { label: "Current", renewals: activeCerts },
    { label: "200-day", renewals: Math.ceil((365 / 200) * activeCerts) },
    { label: "100-day", renewals: Math.ceil((365 / 100) * activeCerts) },
    { label: "47-day", renewals: Math.ceil((365 / 47) * activeCerts) }
  ];
  return (
    <Card variant="framed" title="Projected annual renewals">
      <Stack gap={24}>
        <Stack gap={8}>
          <ChartContainer
            config={renewalConfig}
            className="aspect-auto h-44 w-full"
            initialDimension={{ width: 320, height: 176 }}
          >
            <BarChart
              accessibilityLayer
              data={data}
              margin={{ top: 20, right: 8, bottom: 0, left: 0 }}
            >
              <CartesianGrid vertical={false} stroke="var(--cipher-line)" />
              <XAxis dataKey="label" tickLine={false} axisLine={false} tick={axisTick} />
              <YAxis
                width={36}
                allowDecimals={false}
                tickLine={false}
                axisLine={false}
                tick={axisTick}
                tickFormatter={formatAxisCount}
              />
              <ChartTooltip content={<ChartTooltipContent />} />
              <Bar
                dataKey="renewals"
                fill="var(--color-renewals)"
                maxBarSize={48}
                isAnimationActive={false}
              >
                {data.map((entry, index) => (
                  <Cell
                    key={entry.label}
                    fill={index === 0 ? "var(--chart-1)" : "var(--color-renewals)"}
                  />
                ))}
                <LabelList
                  dataKey="renewals"
                  position="top"
                  fill="var(--cipher-ink)"
                  formatter={(value) => Number(value).toLocaleString()}
                />
              </Bar>
            </BarChart>
          </ChartContainer>
          <SmallText>
            {`Based on ${activeCerts.toLocaleString()} active certificate${activeCerts === 1 ? "" : "s"}`}
          </SmallText>
        </Stack>
        <RenewalHistory projectId={projectId} allActiveCerts={allActiveCerts} />
      </Stack>
    </Card>
  );
};

export const ValidityReadinessSection = ({
  stats,
  projectId
}: {
  stats: TDashboardStats;
  projectId: string;
}) => {
  const buckets = new Map(
    (stats.validityBuckets ?? []).map((entry) => [entry.bucket, entry.count])
  );
  const tlsActiveCerts = [...buckets.values()].reduce((sum, count) => sum + count, 0);
  if (tlsActiveCerts === 0) return null;
  return (
    <Stack gap={16}>
      <Heading level={3} size="subsection">
        47-day validity readiness
      </Heading>
      <Grid gap={16} columns={3}>
        <MandateDeadlines buckets={buckets} activeCerts={tlsActiveCerts} />
        <ProjectedRenewals
          projectId={projectId}
          activeCerts={tlsActiveCerts}
          allActiveCerts={stats.totals.active}
        />
        <DonutCard
          title="TLS certificates by validity period"
          stacked
          slices={validityBuckets.map((entry) => ({
            label: entry.label,
            hint: entry.hint,
            color: entry.color,
            count: buckets.get(entry.bucket) ?? 0
          }))}
        />
      </Grid>
    </Stack>
  );
};
