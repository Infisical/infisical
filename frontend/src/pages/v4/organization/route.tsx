import { createFileRoute, lazyRouteComponent, redirect } from "@tanstack/react-router";

import { authenticateSession, injectOrgDetails } from "@app/helpers/routeGuards";
import { adminQueryKeys, fetchServerConfig } from "@app/hooks/api/admin/queries";
import { fetchOrganizations, organizationKeys } from "@app/hooks/api/organization/queries";

import { V4OrganizationLayout } from "./V4OrganizationLayout";

export const Route = createFileRoute("/organizations/$orgId")({
  beforeLoad: async ({ context, params, location, matches }) => {
    const { assertDemoAvailable, V4_DEMO_ORG_ID } = await import("../mode");
    if (params.orgId === V4_DEMO_ORG_ID) {
      assertDemoAvailable();
      const { demoAdapters } = await import("../data/demo");
      return { v4Mode: "demo" as const, adapters: demoAdapters };
    }
    const serverConfig =
      context.serverConfig ??
      (await context.queryClient.ensureQueryData({
        queryKey: adminQueryKeys.serverConfig(),
        queryFn: fetchServerConfig
      }));
    const session = await (
      authenticateSession({ context: { ...context, serverConfig }, location })
    );
    const { organizationId } = await (
      injectOrgDetails({
        context: { ...context, ...session },
        params,
        location: location
      })
    );
    await context.queryClient.ensureQueryData({
      queryKey: organizationKeys.getUserOrganizations,
      queryFn: fetchOrganizations
    });
    const { pinCertManagerInstance } = await import("../cert-manager/instance-pin");
    await pinCertManagerInstance({
      queryClient: context.queryClient,
      orgId: params.orgId,
      pathname: location.pathname,
      href: location.href,
      matches
    });
    const { liveAdapters } = await import("../data/live");
    return { ...session, organizationId, v4Mode: "live" as const, adapters: liveAdapters };
  },
  component: V4OrganizationLayout,
  pendingMs: Infinity,
  pendingComponent: lazyRouteComponent(() => import("../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../V4ErrorPage"), "V4ErrorPage"),
  notFoundComponent: lazyRouteComponent(() => import("../V4NotFoundPage"), "V4NotFoundPage")
});
