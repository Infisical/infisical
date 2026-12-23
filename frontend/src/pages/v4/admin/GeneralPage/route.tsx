import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { GeneralPage } from "./GeneralPage";

export const Route = createFileRoute("/admin/_v4-admin-shell/")({
  component: GeneralPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
