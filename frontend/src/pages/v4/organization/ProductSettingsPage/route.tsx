import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { ProductSettingsPage } from "./ProductSettingsPage";

export const Route = createFileRoute("/organizations/$orgId/projects/product-settings/$type/")({
  component: ProductSettingsPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
