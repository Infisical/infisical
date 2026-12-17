import { createFileRoute, lazyRouteComponent, redirect } from "@tanstack/react-router";

import { localStorageService } from "@app/helpers/localStorage";
import { authenticateSession } from "@app/helpers/routeGuards";

// Native integrations registered this provider callback with their OAuth apps; the project that
// started the flow is remembered in this browser.
export const Route = createFileRoute("/integrations/$provider/oauth2/callback")({
  beforeLoad: async ({ context, location, params }) => {
    const { organizationId } = await authenticateSession({ context, location });
    const projectId = localStorageService.getIintegrationProjectId();
    if (!organizationId || !projectId) {
      throw redirect({ href: organizationId ? `/organizations/${organizationId}/projects` : "/login" });
    }
    throw redirect({
      href: `/organizations/${organizationId}/projects/secret-management/${projectId}/integrations/${encodeURIComponent(params.provider)}/oauth2/callback${location.searchStr}`,
      replace: true
    });
  },
  staticData: { readiness: "full" },
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
