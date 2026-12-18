import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { ApplicationsPage } from "./ApplicationsPage";

const SearchSchema = z.object({
  search: z.string().optional()
});

export const Route = createFileRoute("/v4/organizations/$orgId/cert-manager/applications/")({
  staticData: { readiness: "full" },
  component: ApplicationsPage,
  validateSearch: zodValidator(SearchSchema),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
