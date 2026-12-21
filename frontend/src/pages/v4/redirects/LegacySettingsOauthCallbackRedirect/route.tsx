import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { authenticateSession } from "@app/helpers/routeGuards";

import { LegacySettingsOauthCallbackRedirect } from "./LegacySettingsOauthCallbackRedirect";

export const Route = createFileRoute("/organization/settings/oauth/callback")({
  beforeLoad: async ({ context, location }) => {
    const { organizationId } = await authenticateSession({ context, location });
    return { organizationId: organizationId! };
  },
  component: LegacySettingsOauthCallbackRedirect,
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
