import { createFileRoute, lazyRouteComponent, redirect } from "@tanstack/react-router";

import { authenticateSession } from "@app/helpers/routeGuards";

import { MfaSessionPage } from "./MfaSessionPage";

export const Route = createFileRoute("/mfa-session/$mfaSessionId")({
  beforeLoad: async ({ context, location }) => {
    await ( authenticateSession({ context, location: location }));
  },
  staticData: { readiness: "full" },
  component: MfaSessionPage,
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
