import { createFileRoute, lazyRouteComponent, redirect } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { authenticateSession } from "@app/helpers/routeGuards";

import { OrgOnboardingPage } from "./OrgOnboardingPage";

const QueryParamsSchema = z.object({
  callback_port: z.coerce.number().optional().catch(undefined),
  preview: z.string().optional().catch(undefined)
});

export const Route = createFileRoute("/organizations/onboarding")({
  validateSearch: zodValidator(QueryParamsSchema),
  beforeLoad: async ({ context, location, search }) => {
    const { canPreviewV4States } = await import("../../mode");
    if (search.preview && canPreviewV4States()) return;
    await ( authenticateSession({ context, location: location }));
  },
  staticData: { readiness: "full" },
  component: OrgOnboardingPage,
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
