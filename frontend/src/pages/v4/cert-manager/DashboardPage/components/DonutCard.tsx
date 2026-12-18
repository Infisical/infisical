import type { ReactNode } from "react";
import { Card } from "@infisical/cipher/ui/card";
import { DistributionChart } from "@infisical/cipher/ui/distribution-chart";
import { Stack } from "@infisical/cipher/ui/layout";
import { useParams } from "@tanstack/react-router";

import { v4Path } from "../../../links";
import { type InventoryFilters, MAX_DONUT_SEGMENTS } from "./dashboard.utils";

export type DonutSlice = {
  label: string;
  count: number;
  color?: string;
  filters?: InventoryFilters;
};

const inventory = v4Path("/organizations/$orgId/cert-manager/inventory");

export const DonutCard = ({
  title,
  label,
  slices,
  emptyTitle = "No data available",
  children
}: {
  title: string;
  label: string;
  slices: DonutSlice[];
  emptyTitle?: string;
  children?: ReactNode;
}) => {
  const { orgId } = useParams({ from: "/v4/organizations/$orgId" });
  return (
    <Card variant="framed" title={title}>
      <Stack gap={24}>
        <DistributionChart
          label={label}
          empty={emptyTitle}
          max={MAX_DONUT_SEGMENTS}
          items={slices.map((slice, index) => ({
            id: String(index),
            label: slice.label,
            value: slice.count,
            color: slice.color,
            link: slice.filters
              ? { to: inventory, params: { orgId }, search: slice.filters }
              : undefined
          }))}
        />
        {slices.some((slice) => slice.count > 0) && children}
      </Stack>
    </Card>
  );
};
