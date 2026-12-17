import { createFileRoute, lazyRouteComponent, redirect } from "@tanstack/react-router";

import { authenticateSession } from "@app/helpers/routeGuards";

import { LegacyAppConnectionOauthCallbackRedirect } from "./LegacyAppConnectionOauthCallbackRedirect";

export const Route = createFileRoute(
  "/organization/app-connections/$appConnection/oauth/callback"
)({
  beforeLoad: async ({ context, location }) => {
    const { organizationId } = await (
      authenticateSession({ context, location: location })
    );
    return { organizationId: organizationId! };
  },
  staticData: { readiness: "full" },
  component: LegacyAppConnectionOauthCallbackRedirect,
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
