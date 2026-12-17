import { createFileRoute, lazyRouteComponent, redirect } from "@tanstack/react-router";

import { authenticateSession } from "@app/helpers/routeGuards";

import { LegacyPamAccessRedirect } from "./LegacyPamAccessRedirect";

export const Route = createFileRoute("/pam/access")({
  beforeLoad: async ({ context, location }) => {
    const { organizationId } = await (
      authenticateSession({ context, location: location })
    );
    return { organizationId: organizationId! };
  },
  staticData: { readiness: "full" },
  component: LegacyPamAccessRedirect,
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
