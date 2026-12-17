import { createFileRoute, lazyRouteComponent, redirect } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { authenticateSession } from "@app/helpers/routeGuards";

import { NoOrgPage } from "./NoOrgPage";

const QueryParamsSchema = z.object({
  preview: z.string().optional().catch(undefined)
});

export const Route = createFileRoute("/organizations/none")({
  validateSearch: zodValidator(QueryParamsSchema),
  beforeLoad: async ({ context, location, search }) => {
    const { canPreviewV4States } = await import("../../mode");
    if (search.preview && canPreviewV4States()) return;
    await ( authenticateSession({ context, location: location }));
  },
  staticData: { readiness: "full" },
  component: NoOrgPage,
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
