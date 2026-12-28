import {
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { isManagedMcpGateway, mcpGatewayConnectOptions } from "@app/helpers/agentVaultMcpGateways";

import { useProjectPermission } from "../../access/permissions";
import { useV4Adapter } from "../../data/adapters";

// One page covers any real project: the server caps MCP gateways per project below this.
const MAX_MCP_GATEWAYS = 20;

/**
 * The project's MCP gateways, for whoever can see proxies. `endpoints` are the ones apps can sign in through now;
 * `options` adds the managed one while it can't take sign-ins, so a page that offers to connect an app can say why.
 */
export const useAgentVaultMcpEndpoints = (projectId: string) => {
  const resources = useV4Adapter("agentVaultResources");
  const { permission } = useProjectPermission(projectId);
  const canReadProxies = permission.can(
    ProjectPermissionAgentVaultProxyActions.Read,
    ProjectPermissionSub.AgentVaultProxies
  );
  const canEditProxies = permission.can(
    ProjectPermissionAgentVaultProxyActions.Edit,
    ProjectPermissionSub.AgentVaultProxies
  );
  const { data, isPending, error } = resources.useMcpGateways(
    projectId,
    { orderBy: "name", orderDirection: "asc", limit: MAX_MCP_GATEWAYS },
    { enabled: canReadProxies }
  );
  const mcpGateways = data?.mcpGateways ?? [];
  const options = mcpGatewayConnectOptions(mcpGateways);
  const endpoints = options.filter((option) => option.url);
  const selfHosted = mcpGateways.filter((mcpGateway) => !isManagedMcpGateway(mcpGateway));
  return {
    options,
    endpoints,
    selfHosted,
    canRead: canReadProxies,
    isLoaded: canReadProxies && !isPending,
    isLoadFailed: Boolean(error) && !data,
    canEditProxies
  };
};

export type TAgentVaultMcpEndpoints = ReturnType<typeof useAgentVaultMcpEndpoints>;
