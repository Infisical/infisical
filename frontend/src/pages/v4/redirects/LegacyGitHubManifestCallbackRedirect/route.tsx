import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

import { authenticateSession } from "@app/helpers/routeGuards";

import { LegacyGitHubManifestCallbackRedirect } from "./LegacyGitHubManifestCallbackRedirect";

export const Route = createFileRoute("/organization/app-connections/github/manifest/callback")({
  beforeLoad: async ({ context, location }) => {
    const { organizationId } = await authenticateSession({ context, location });
    return { organizationId: organizationId! };
  },
  component: LegacyGitHubManifestCallbackRedirect,
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
