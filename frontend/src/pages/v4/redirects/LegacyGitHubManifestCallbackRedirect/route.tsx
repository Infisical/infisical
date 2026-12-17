import { createFileRoute, lazyRouteComponent, redirect } from "@tanstack/react-router";

import { authenticateSession } from "@app/helpers/routeGuards";

import { LegacyGitHubManifestCallbackRedirect } from "./LegacyGitHubManifestCallbackRedirect";

export const Route = createFileRoute("/organization/app-connections/github/manifest/callback")({
  beforeLoad: async ({ context, location }) => {
    const { organizationId } = await (
      authenticateSession({ context, location: location })
    );
    return { organizationId: organizationId! };
  },
  staticData: { readiness: "full" },
  component: LegacyGitHubManifestCallbackRedirect,
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
