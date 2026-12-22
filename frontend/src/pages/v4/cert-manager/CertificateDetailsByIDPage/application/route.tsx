import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { CertificateDetailsByIDPage } from "../CertificateDetailsByIDPage";

export const Route = createFileRoute(
  "/organizations/$orgId/cert-manager/applications/$applicationName/certificates/$certificateId"
)({
  component: CertificateDetailsByIDPage,
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
