import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { InfraRunDetailPage } from "./InfraRunDetailPage";

const QueryParamsSchema = z.object({
  planAgain: z.boolean().optional().catch(undefined)
});

export const Route = createFileRoute(
  "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/runs/$runId"
)({
  component: InfraRunDetailPage,
  validateSearch: zodValidator(QueryParamsSchema),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
