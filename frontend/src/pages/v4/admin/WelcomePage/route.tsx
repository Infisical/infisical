import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { WelcomePage } from "./WelcomePage";

export const Route = createFileRoute("/admin/welcome")({
  staticData: { readiness: "full" },
  component: WelcomePage,
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
