import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { CertManagerAppConnectionsRedirect } from "./CertManagerAppConnectionsRedirect";

export const Route = createFileRoute("/organizations/$orgId/cert-manager/app-connections")({
  component: CertManagerAppConnectionsRedirect,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
