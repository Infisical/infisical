import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { SetupPage } from "./SetupPage";

export const Route = createFileRoute("/admin/setup")({
  component: SetupPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
