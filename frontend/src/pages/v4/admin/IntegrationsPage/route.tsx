import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { IntegrationsPage } from "./IntegrationsPage";

export const Route = createFileRoute("/admin/_v4-admin-shell/integrations")({
  staticData: { readiness: "full" },
  component: IntegrationsPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
