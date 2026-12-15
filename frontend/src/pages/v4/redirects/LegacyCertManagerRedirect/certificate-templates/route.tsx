import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { LegacyCertificateTemplatesNotice } from "../LegacyCertManagerRedirect";

export const Route = createFileRoute(
  "/v4/organizations/$orgId/cert-manager/certificate-templates/"
)({
  staticData: { readiness: "full" },
  component: LegacyCertificateTemplatesNotice,
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
