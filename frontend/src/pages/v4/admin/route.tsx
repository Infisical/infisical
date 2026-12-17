import {
  createFileRoute,
  lazyRouteComponent,
  redirect,
  retainSearchParams
} from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { authenticateSession, injectOrgDetails } from "@app/helpers/routeGuards";
import { adminQueryKeys, fetchServerConfig } from "@app/hooks/api/admin/queries";
import { fetchOrganizations, organizationKeys } from "@app/hooks/api/organization/queries";

import { V4AdminRoot } from "./V4AdminRoot";

export const Route = createFileRoute("/admin")({
  validateSearch: zodValidator(z.object({ demo: z.boolean().optional().catch(undefined) })),
  search: { middlewares: [retainSearchParams(["demo"])] },
  beforeLoad: async ({ context, location, matches, search }) => {
    const { assertDemoAvailable, V4_DEMO_ORG_ID } = await import("../mode");
    if (search.demo) {
      assertDemoAvailable();
      const { demoAdapters } = await import("../data/demo");
      return { v4Mode: "demo" as const, adapters: demoAdapters, organizationId: V4_DEMO_ORG_ID };
    }
    const serverConfig =
      context.serverConfig ??
      (await context.queryClient.ensureQueryData({
        queryKey: adminQueryKeys.serverConfig(),
        queryFn: fetchServerConfig
      }));
    const session = await (
      authenticateSession({
        context: { ...context, serverConfig },
        location: location
      })
    );
    const { organizationId } = await (
      injectOrgDetails({ context: { ...context, ...session }, params: {}, location })
    );
    if (!session.user.superAdmin) {
      throw redirect({
        href: `/organizations/${organizationId}/projects`,
        replace: true
      });
    }
    await context.queryClient.ensureQueryData({
      queryKey: organizationKeys.getUserOrganizations,
      queryFn: fetchOrganizations
    });
    const { liveAdapters } = await import("../data/live");
    return { ...session, organizationId, v4Mode: "live" as const, adapters: liveAdapters };
  },
  component: V4AdminRoot,
  pendingMs: Infinity,
  pendingComponent: lazyRouteComponent(() => import("../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../V4ErrorPage"), "V4ErrorPage"),
  notFoundComponent: lazyRouteComponent(() => import("../V4NotFoundPage"), "V4NotFoundPage")
});
