import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { LegacySubscribersNotice } from "../LegacyCertManagerRedirect";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/cert-manager/subscribers/$subscriberName"
)({
  staticData: { readiness: "full" },
  component: LegacySubscribersNotice,
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
