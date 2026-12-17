import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { PamIndexRedirect } from "./PamIndexRedirect";

export const Route = createFileRoute("/organizations/$orgId/pam/")({
  staticData: { readiness: "full" },
  component: PamIndexRedirect,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
