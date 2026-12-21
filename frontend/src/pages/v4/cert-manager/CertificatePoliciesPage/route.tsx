import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { CertificatePoliciesPage } from "./CertificatePoliciesPage";

export const Route = createFileRoute("/organizations/$orgId/cert-manager/certificate-policies/")({
  component: CertificatePoliciesPage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
