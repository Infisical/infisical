import { useMatchRoute, useNavigate } from "@tanstack/react-router";

import {
  canMcpGatewayTakeSignIns,
  isManagedMcpGateway,
  managedMcpGatewayState
} from "@app/helpers/agentVaultMcpGateways";
import { canSetUpAgentVault } from "@app/helpers/agentVaultPermissions";
import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";
import { useLocalStorageState } from "@app/hooks";
import { AgentVaultSessionScope } from "@app/hooks/api/agentVault/enums";

import { useProjectPermission } from "../../access/permissions";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";

const DISMISSED_STORAGE_KEY = "agentVaultSetupChecklistDismissed";

const NOTHING_DISMISSED: Record<string, boolean | undefined> = {};

const PROXY_PAGE_SIZE = 20;

export enum AgentVaultSetupStep {
  Proxy = "proxy",
  AccessBundle = "access-bundle",
  Service = "service",
  Session = "session"
}

export const useAgentVaultSetupProgress = (orgId: string, projectId: string) => {
  const agentVault = useV4Adapter("agentVault");
  const agentVaultResources = useV4Adapter("agentVaultResources");
  const { permission, isPending: isPermissionPending } = useProjectPermission(projectId);
  const isPermissionLoaded = !isPermissionPending;
  const canSetUp = Boolean(projectId) && canSetUpAgentVault(permission);

  const proxies = agentVault.useProxies(
    orgId,
    projectId,
    { limit: PROXY_PAGE_SIZE },
    { enabled: canSetUp, pollUntil: (data) => data.proxies.some((proxy) => proxy.heartbeat) }
  );
  // Stops once either kind has connected, since either one completes the step.
  const mcpGateways = agentVaultResources.useMcpGateways(
    projectId,
    { limit: PROXY_PAGE_SIZE },
    {
      enabled: canSetUp,
      refetchInterval: (query) =>
        query.state.data?.mcpGateways.some(canMcpGatewayTakeSignIns) ||
        proxies.data?.proxies.some((proxy) => proxy.heartbeat)
          ? false
          : 30_000
    }
  );
  const newestBundles = agentVault.useAccessBundles(
    orgId,
    projectId,
    { orderBy: "createdAt", orderDirection: "desc", limit: 1 },
    { enabled: canSetUp }
  );
  const fullestBundles = agentVault.useAccessBundles(
    orgId,
    projectId,
    { orderBy: "serviceCount", orderDirection: "desc", limit: 1 },
    { enabled: canSetUp }
  );
  const sessions = agentVault.useSessions(
    orgId,
    projectId,
    { scope: AgentVaultSessionScope.All, limit: 1 },
    { enabled: canSetUp, pollUntil: (data) => data.totalCount > 0 }
  );
  const queries = [proxies, mcpGateways, newestBundles, fullestBundles, sessions];

  const [dismissed, setDismissed] = useLocalStorageState(DISMISSED_STORAGE_KEY, NOTHING_DISMISSED);
  const isDismissed = Boolean(dismissed?.[projectId]);

  const isLoaded = queries.every((query) => Boolean(query.data));
  const isFailed = queries.some((query) => Boolean(query.error) && !query.data);
  const hasProxy = (proxies.data?.totalCount ?? 0) > 0;
  const hasConnectedProxy = Boolean(proxies.data?.proxies.some((proxy) => proxy.heartbeat));
  const managedMcpGateway = mcpGateways.data?.mcpGateways.find(isManagedMcpGateway);
  // The managed MCP gateway counts once it's on. Turned off, it is still something to set up on the MCP gateways page;
  // unavailable on this instance, it isn't.
  const isManagedMcpGatewayOff = Boolean(
    managedMcpGateway && managedMcpGatewayState(managedMcpGateway) === "disabled"
  );
  const hasMcpGateway = Boolean(
    mcpGateways.data?.mcpGateways.some(
      (mcpGateway) =>
        !isManagedMcpGateway(mcpGateway) || managedMcpGatewayState(mcpGateway) !== "unavailable"
    )
  );
  const hasConnectedMcpGateway = Boolean(
    mcpGateways.data?.mcpGateways.some(canMcpGatewayTakeSignIns)
  );
  const hasConnectedProxyOrMcpGateway = hasConnectedProxy || hasConnectedMcpGateway;
  const newestBundle = newestBundles.data?.accessBundles[0];
  const hasService = (fullestBundles.data?.accessBundles[0]?.serviceCount ?? 0) > 0;
  const hasSession = (sessions.data?.totalCount ?? 0) > 0;
  const completedCount = [
    hasConnectedProxyOrMcpGateway,
    Boolean(newestBundle),
    hasService,
    hasSession
  ].filter(Boolean).length;

  let nextStep: AgentVaultSetupStep | null = null;
  if (!hasConnectedProxyOrMcpGateway) nextStep = AgentVaultSetupStep.Proxy;
  else if (!newestBundle) nextStep = AgentVaultSetupStep.AccessBundle;
  else if (!hasService) nextStep = AgentVaultSetupStep.Service;
  else if (!hasSession) nextStep = AgentVaultSetupStep.Session;

  const isIncomplete = canSetUp && isLoaded && completedCount < 4;

  return {
    isPermissionLoaded,
    canSetUp,
    isLoaded,
    isFailed,
    isVisible: isIncomplete && !isDismissed,
    canRestore: isIncomplete && isDismissed,
    dismiss: () => setDismissed((current) => ({ ...current, [projectId]: true })),
    restore: () => setDismissed((current) => ({ ...current, [projectId]: undefined })),
    hasProxy,
    hasMcpGateway,
    isManagedMcpGatewayOff,
    hasConnectedProxyOrMcpGateway,
    newestBundle,
    hasService,
    hasSession,
    completedCount,
    nextStep: isLoaded ? nextStep : null
  };
};

export type TAgentVaultSetupProgress = ReturnType<typeof useAgentVaultSetupProgress>;

// Every target here takes the `create` search flag (agentVaultCreateIntentSearchParams). Setting a project up is
// admin work, so a bundle step opens the All resources view of the bundles. The proxy step opens MCP gateways when
// only a gateway exists.
export const agentVaultSetupStepLink = (
  step: AgentVaultSetupStep,
  orgId: string,
  projectId: string,
  progress?: Pick<TAgentVaultSetupProgress, "hasProxy" | "hasMcpGateway" | "newestBundle">
) => {
  const newestBundleId = progress?.newestBundle?.id;
  if (step === AgentVaultSetupStep.Proxy && progress?.hasMcpGateway && !progress.hasProxy)
    return {
      to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/mcp-gateways"),
      params: { orgId, projectId }
    } as const;
  if (step === AgentVaultSetupStep.Proxy)
    return {
      to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/proxies"),
      params: { orgId, projectId }
    } as const;
  if (step === AgentVaultSetupStep.Service && newestBundleId)
    return {
      to: v4Path(
        "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId"
      ),
      params: { orgId, projectId, accessBundleId: newestBundleId },
      search: allResourcesSearch
    } as const;
  if (step === AgentVaultSetupStep.Session)
    return {
      to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services"),
      params: { orgId, projectId }
    } as const;
  return {
    to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/access-bundles"),
    params: { orgId, projectId },
    search: allResourcesSearch
  } as const;
};

// A created-but-unconnected proxy or MCP gateway has nothing left to create, so its step only opens the page.
const doesStepOpenCreate = (
  step: AgentVaultSetupStep,
  progress: Pick<TAgentVaultSetupProgress, "hasProxy" | "hasMcpGateway">
) => step !== AgentVaultSetupStep.Proxy || (!progress.hasProxy && !progress.hasMcpGateway);

export const useOpenAgentVaultSetupStep = (
  orgId: string,
  projectId: string,
  progress: Pick<TAgentVaultSetupProgress, "hasProxy" | "hasMcpGateway" | "newestBundle">
) => {
  const navigate = useNavigate();
  const matchRoute = useMatchRoute();
  return (step: AgentVaultSetupStep) => {
    const link = agentVaultSetupStepLink(step, orgId, projectId, progress);
    const opensCreate = doesStepOpenCreate(step, progress);
    // My and All services share a path, so only the search tells them apart.
    const isHere = Boolean(
      matchRoute({
        to: link.to,
        params: link.params as never,
        search: ("search" in link ? link.search : undefined) as never
      })
    );
    if (isHere && !opensCreate) return;
    navigate({
      to: link.to,
      params: link.params as never,
      search: {
        ...("search" in link ? link.search : {}),
        ...(opensCreate ? { create: true } : {})
      } as never,
      // The same URL again would push a duplicate history entry.
      replace: isHere
    });
  };
};
