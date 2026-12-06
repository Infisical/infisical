import {
  createFileRoute,
  lazyRouteComponent,
  redirect,
  retainSearchParams
} from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { authenticateSession, injectOrgDetails } from "@app/helpers/routeGuards";
import { hasV3Page, toV3Href, toV4Href, v4Readiness } from "@app/helpers/v4Bridge";
import { adminQueryKeys, fetchServerConfig } from "@app/hooks/api/admin/queries";
import { fetchOrganizations, organizationKeys } from "@app/hooks/api/organization/queries";

import { V4AdminRoot } from "./V4AdminRoot";

export const Route = createFileRoute("/v4/admin")({
  validateSearch: zodValidator(z.object({ demo: z.boolean().optional().catch(undefined) })),
  search: { middlewares: [retainSearchParams(["demo"])] },
  beforeLoad: async ({ context, location, matches, search }) => {
    const { assertDemoAvailable, isV4AppEnabled, V4_DEMO_ORG_ID } = await import("../mode");
    if (search.demo) {
      assertDemoAvailable();
      const { demoAdapters } = await import("../data/demo");
      return { v4Mode: "demo" as const, adapters: demoAdapters, organizationId: V4_DEMO_ORG_ID };
    }
    if (
      !isV4AppEnabled() ||
      (v4Readiness(matches) === "none" && hasV3Page(toV3Href(location.pathname)))
    ) {
      throw redirect({ href: toV3Href(location.href), replace: true });
    }
    const { toV3Location, withV4Redirects } = await import("../auth/paths");
    const serverConfig =
      context.serverConfig ??
      (await context.queryClient.ensureQueryData({
        queryKey: adminQueryKeys.serverConfig(),
        queryFn: fetchServerConfig
      }));
    const session = await withV4Redirects(() =>
      authenticateSession({
        context: { ...context, serverConfig },
        location: toV3Location(location)
      })
    );
    const { organizationId } = await withV4Redirects(() =>
      injectOrgDetails({ context: { ...context, ...session }, params: {}, location })
    );
    if (!session.user.superAdmin) {
      throw redirect({
        href: toV4Href(`/organizations/${organizationId}/projects`),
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
