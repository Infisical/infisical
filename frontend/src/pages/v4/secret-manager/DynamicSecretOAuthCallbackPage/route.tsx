import { createFileRoute, lazyRouteComponent, redirect } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { authenticateSession } from "@app/helpers/routeGuards";

import { DynamicSecretOAuthCallbackPage } from "./DynamicSecretOAuthCallbackPage";

// Provider text is trimmed rather than refused, so an over-long description still shows its error.
const providerText = (max: number) =>
  z
    .string()
    .transform((value) => value.slice(0, max))
    .optional()
    .catch(undefined);

const SearchSchema = z.object({
  code: z.string().min(1).max(4096).optional().catch(undefined),
  state: z.string().min(1).max(256).optional().catch(undefined),
  error: providerText(256),
  error_description: providerText(1024),
  org: z.string().optional().catch(undefined)
});

export const Route = createFileRoute("/v4/dynamic-secrets/oauth/callback")({
  validateSearch: zodValidator(SearchSchema),
  beforeLoad: async ({ context, location, search }) => {
    const { isV4AppEnabled, V4_DEMO_ORG_ID } = await import("../../mode");
    if (search.org === V4_DEMO_ORG_ID) {
      const { demoAdapters } = await import("../../data/demo");
      return { v4Mode: "demo" as const, adapters: demoAdapters, organizationId: V4_DEMO_ORG_ID };
    }
    if (!isV4AppEnabled()) {
      throw redirect({ href: location.href.replace(/^\/v4/, ""), replace: true });
    }
    const { toV3Location, withV4Redirects } = await import("../../auth/paths");
    const { organizationId } = await withV4Redirects(() =>
      authenticateSession({ context, location: toV3Location(location) })
    );
    const { liveAdapters } = await import("../../data/live");
    return { v4Mode: "live" as const, adapters: liveAdapters, organizationId };
  },
  staticData: { readiness: "full" },
  component: DynamicSecretOAuthCallbackPage,
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
