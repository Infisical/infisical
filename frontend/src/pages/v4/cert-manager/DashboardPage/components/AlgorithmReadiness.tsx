import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent
} from "@infisical/cipher/ui/chart";
import { Stack } from "@infisical/cipher/ui/layout";
import { Meta } from "@infisical/cipher/ui/text";
import { Bar, BarChart, Cell, XAxis, YAxis } from "recharts";

import { certKeyAlgorithmToNameMap, isPqcAlgorithm } from "@app/hooks/api/certificates/constants";
import type { TDashboardStats } from "@app/hooks/api/certificates/types";

const MAX_ALGORITHMS = 5;

const config = {
  count: { label: "Certificates" }
} satisfies ChartConfig;

const axisTick = { fill: "var(--cipher-text2)", style: { fill: "var(--cipher-text2)" } };

export const AlgorithmReadiness = ({ stats }: { stats: TDashboardStats }) => {
  const algorithms = stats.distributions.byAlgorithm
    .filter((entry) => entry.count > 0 && entry.label !== "Unknown")
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_ALGORITHMS)
    .map((entry) => ({
      label:
        (certKeyAlgorithmToNameMap as Record<string, string>)[entry.label] ??
        entry.label.replace(/_/g, " "),
      count: entry.count,
      pqc: isPqcAlgorithm(entry.label)
    }));
  if (!algorithms.length) return null;
  return (
    <Stack gap={8}>
      <Meta mono={false}>Most used key algorithms</Meta>
      <ChartContainer
        config={config}
        className="aspect-auto h-40 w-full"
        initialDimension={{ width: 480, height: 160 }}
      >
        <BarChart
          accessibilityLayer
          layout="vertical"
          data={algorithms}
          margin={{ top: 0, right: 8, bottom: 0, left: 0 }}
          barCategoryGap={6}
        >
          <XAxis type="number" hide allowDecimals={false} />
          <YAxis
            type="category"
            dataKey="label"
            width={112}
            tickLine={false}
            axisLine={false}
            tick={axisTick}
          />
          <ChartTooltip content={<ChartTooltipContent hideLabel={false} />} />
          <Bar dataKey="count" isAnimationActive={false}>
            {algorithms.map((entry) => (
              <Cell key={entry.label} fill={entry.pqc ? "var(--cipher-ok)" : "var(--chart-2)"} />
            ))}
          </Bar>
        </BarChart>
      </ChartContainer>
    </Stack>
  );
};
