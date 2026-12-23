import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { HsmConnectorDetailsByIDPage } from "./HsmConnectorDetailsByIDPage";

export const Route = createFileRoute(
  "/organizations/$orgId/cert-manager/hsm-connectors/$connectorId"
)({
  component: HsmConnectorDetailsByIDPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
