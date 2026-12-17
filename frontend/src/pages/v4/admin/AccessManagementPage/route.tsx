import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { AccessManagementPage } from "./AccessManagementPage";

export const Route = createFileRoute("/admin/_v4-admin-shell/access-management")({
  staticData: { readiness: "full" },
  component: AccessManagementPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
