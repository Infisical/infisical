import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { ProductSettingsTabRedirect } from "../ProductSettingsTabRedirect";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/projects/cert-manager/product-settings"
)({
  staticData: { readiness: "full" },
  component: ProductSettingsTabRedirect,
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
