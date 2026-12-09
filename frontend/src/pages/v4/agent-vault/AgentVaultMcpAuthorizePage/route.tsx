import { createFileRoute, lazyRouteComponent, redirect } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { authenticateSession } from "@app/helpers/routeGuards";
import { fetchOrganizations, organizationKeys } from "@app/hooks/api/organization/queries";

import { AgentVaultMcpAuthorizePage } from "./AgentVaultMcpAuthorizePage";

// The app's OAuth query string, as Agent Vault's /authorize passed it on, plus the organization picked on this page.
// Every field is optional so an incomplete link reaches the page and is explained there.
const SearchSchema = z.object({
  response_type: z.string().optional(),
  client_id: z.string().optional(),
  redirect_uri: z.string().optional(),
  state: z.string().optional(),
  code_challenge: z.string().optional(),
  code_challenge_method: z.string().optional(),
  scope: z.string().optional(),
  resource: z.string().optional(),
  orgId: z.string().optional(),
  org: z.string().optional().catch(undefined)
});

export const Route = createFileRoute("/v4/agent-vault/mcp/authorize")({
  validateSearch: zodValidator(SearchSchema),
  beforeLoad: async ({ context, location, search }) => {
    const { isV4AppEnabled, V4_DEMO_ORG_ID } = await import("../../mode");
    if (search.org === V4_DEMO_ORG_ID) {
      const { demoAdapters } = await import("../../data/demo");
      return {
        v4Mode: "demo" as const,
        adapters: demoAdapters,
        organizationId: V4_DEMO_ORG_ID,
        accountEmail: "sarah.lin@acme.dev",
        organizations: []
      };
    }
    if (!isV4AppEnabled()) {
      throw redirect({ href: location.href.replace(/^\/v4/, ""), replace: true });
    }
    const { toV3Location, withV4Redirects } = await import("../../auth/paths");
    const session = await withV4Redirects(() =>
      authenticateSession({ context, location: toV3Location(location) })
    );
    // The organization switch checks the target's SSO enforcement before handing over to the picker.
    const organizations = await context.queryClient.ensureQueryData({
      queryKey: organizationKeys.getUserOrganizations,
      queryFn: fetchOrganizations
    });
    const { liveAdapters } = await import("../../data/live");
    return {
      v4Mode: "live" as const,
      adapters: liveAdapters,
      organizationId: session.organizationId,
      accountEmail: session.user.email || session.user.username,
      organizations
    };
  },
  staticData: { readiness: "full" },
  component: AgentVaultMcpAuthorizePage,
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
