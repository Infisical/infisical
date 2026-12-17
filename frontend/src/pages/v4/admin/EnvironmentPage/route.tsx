import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { EnvironmentPage } from "./EnvironmentPage";

export const Route = createFileRoute("/admin/_v4-admin-shell/environment")({
  staticData: { readiness: "full" },
  component: EnvironmentPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
