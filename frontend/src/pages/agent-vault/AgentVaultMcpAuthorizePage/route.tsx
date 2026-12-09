import { createFileRoute } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";
import { z } from "zod";

import { handoffToV4 } from "@app/helpers/v4Bridge";
import { projectKeys } from "@app/hooks/api";
import { getAgentVaultMcpAuthorizationRequestQuery } from "@app/hooks/api/agentVault/queries";
import { fetchProjectById } from "@app/hooks/api/projects/queries";
import { ProjectType } from "@app/hooks/api/projects/types";
import { fetchUserProjectPermissions, roleQueryKeys } from "@app/hooks/api/roles/queries";

import { AgentVaultMcpAuthorizePage } from "./AgentVaultMcpAuthorizePage";
import { toAuthorizationRequestParams } from "./authorizeSearch";

// The app's OAuth query string, as Agent Vault's /authorize passed it on, plus the organization picked on this page.
// Every field is optional so an incomplete link reaches the page and is explained there.
const AuthorizeSearchSchema = z.object({
  response_type: z.string().optional(),
  client_id: z.string().optional(),
  redirect_uri: z.string().optional(),
  state: z.string().optional(),
  code_challenge: z.string().optional(),
  code_challenge_method: z.string().optional(),
  scope: z.string().optional(),
  resource: z.string().optional(),
  orgId: z.string().uuid().optional()
});

export const Route = createFileRoute(
  "/_authenticate/_inject-org-details/agent-vault/mcp/authorize"
)({
  component: AgentVaultMcpAuthorizePage,
  validateSearch: zodValidator(AuthorizeSearchSchema),
  // The personal-values dialog and what it opens read the project from route context, as on Agent Vault's
  // org-scoped pages, so the request is read here and its project published once the server names one.
  beforeLoad: async ({ context, location, search }) => {
    handoffToV4(location);
    const base = { productType: ProjectType.AgentVault };
    const params = toAuthorizationRequestParams(search);
    if (!params) return base;

    try {
      const request = await context.queryClient.ensureQueryData(
        getAgentVaultMcpAuthorizationRequestQuery(context.organizationId, params)
      );
      const projectId = request.refusal ? undefined : request.project?.id;
      if (!projectId) return base;

      await Promise.all([
        context.queryClient.ensureQueryData({
          queryKey: projectKeys.getProjectById(projectId),
          queryFn: () => fetchProjectById(projectId)
        }),
        context.queryClient.ensureQueryData({
          queryKey: roleQueryKeys.getUserProjectPermissions({ projectId }),
          queryFn: () => fetchUserProjectPermissions({ projectId })
        })
      ]);
      return { ...base, implicitProjectId: projectId };
    } catch {
      // The page asks again and shows the server's message.
      return base;
    }
  }
});
