import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { CachingPage } from "./CachingPage";

export const Route = createFileRoute("/admin/_v4-admin-shell/caching")({
  component: CachingPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
