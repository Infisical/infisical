import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { ViewSecretRequestPage } from "./ViewSecretRequestPage";

export const Route = createFileRoute("/_v4-public/secret-request/secret/$secretRequestId")({
  component: ViewSecretRequestPage,
  errorComponent: lazyRouteComponent(() => import("../../../V4ErrorPage"), "V4ErrorPage")
});
