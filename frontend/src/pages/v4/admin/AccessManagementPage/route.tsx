import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { AccessManagementPage } from "./AccessManagementPage";

export const Route = createFileRoute("/admin/_v4-admin-shell/access-management")({
  component: AccessManagementPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
