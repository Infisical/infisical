import { linkOptions } from "@tanstack/react-router";

import { useProject, useProjectPermission } from "@app/context";
import { canSetUpAgentVault } from "@app/helpers/agentVaultPermissions";
import { useLocalStorageState } from "@app/hooks";
import {
  AgentVaultSessionScope,
  useListAgentVaultAccessBundles,
  useListAgentVaultMcpGateways,
  useListAgentVaultProxies,
  useListAgentVaultSessions
} from "@app/hooks/api/agentVault";

const DISMISSED_STORAGE_KEY = "agentVaultSetupChecklistDismissed";

// Stable identity: useLocalStorageState re-runs its seeding effect whenever this changes.
const NOTHING_DISMISSED: Record<string, boolean | undefined> = {};

// The API allows at most 10 proxies and 10 MCP gateways per project, so one page holds them all.
const PROXY_PAGE_SIZE = 20;

const POLL_INTERVAL_MS = 30_000;

export enum AgentVaultSetupStep {
  Proxy = "proxy",
  AccessBundle = "access-bundle",
  Service = "service",
  Session = "session"
}

// None of these queries runs for someone who can't set Agent Vault up: listing everyone's sessions takes Read Any on the
// server, and the rest only feed the checklist.
export const useAgentVaultSetupProgress = () => {
  const { projectId } = useProject();
  const { permission } = useProjectPermission();
  const canSetUp = canSetUpAgentVault(permission);

  // These two poll so a proxy coming online or a session created elsewhere ticks its step off, and stop
  // once that has happened: the sidebar mounts this hook on every Agent Vault page.
  const proxies = useListAgentVaultProxies(
    projectId,
    { limit: PROXY_PAGE_SIZE },
    {
      enabled: canSetUp,
      refetchInterval: (query) =>
        query.state.data?.proxies.some((proxy) => proxy.heartbeat) ? false : POLL_INTERVAL_MS
    }
  );
  // Stops once either kind has connected, since either one completes the step.
  const mcpGateways = useListAgentVaultMcpGateways(
    projectId,
    { limit: PROXY_PAGE_SIZE },
    {
      enabled: canSetUp,
      refetchInterval: (query) =>
        query.state.data?.mcpGateways.some((mcpGateway) => mcpGateway.heartbeat) ||
        proxies.data?.proxies.some((proxy) => proxy.heartbeat)
          ? false
          : POLL_INTERVAL_MS
    }
  );
  const newestBundles = useListAgentVaultAccessBundles(
    projectId,
    { orderBy: "createdAt", orderDirection: "desc", limit: 1 },
    { enabled: canSetUp }
  );
  const fullestBundles = useListAgentVaultAccessBundles(
    projectId,
    { orderBy: "serviceCount", orderDirection: "desc", limit: 1 },
    { enabled: canSetUp }
  );
  const sessions = useListAgentVaultSessions(
    projectId,
    { scope: AgentVaultSessionScope.All, limit: 1 },
    {
      enabled: canSetUp,
      refetchInterval: (query) =>
        (query.state.data?.totalCount ?? 0) > 0 ? false : POLL_INTERVAL_MS
    }
  );
  const queries = [proxies, mcpGateways, newestBundles, fullestBundles, sessions];

  const [dismissed, setDismissed] = useLocalStorageState(DISMISSED_STORAGE_KEY, NOTHING_DISMISSED);
  const isDismissed = Boolean(dismissed?.[projectId]);

  const isLoaded = queries.every((query) => Boolean(query.data));
  // A query with no data left after its retries would otherwise hold every caller waiting forever.
  const isFailed = queries.some((query) => query.isError && !query.data);
  const hasProxy = (proxies.data?.totalCount ?? 0) > 0;
  const hasConnectedProxy = Boolean(proxies.data?.proxies.some((proxy) => proxy.heartbeat));
  const hasMcpGateway = (mcpGateways.data?.totalCount ?? 0) > 0;
  const hasConnectedMcpGateway = Boolean(
    mcpGateways.data?.mcpGateways.some((mcpGateway) => mcpGateway.heartbeat)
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
    canSetUp,
    isLoaded,
    isFailed,
    isVisible: isIncomplete && !isDismissed,
    canRestore: isIncomplete && isDismissed,
    dismiss: () => setDismissed((current) => ({ ...current, [projectId]: true })),
    restore: () => setDismissed((current) => ({ ...current, [projectId]: undefined })),
    hasProxy,
    hasMcpGateway,
    hasConnectedProxyOrMcpGateway,
    newestBundle,
    hasService,
    hasSession,
    completedCount,
    nextStep: isLoaded ? nextStep : null
  };
};

export type TAgentVaultSetupProgress = ReturnType<typeof useAgentVaultSetupProgress>;

// The page that owns a step. The Service step needs a bundle to land on, and the Proxy step opens MCP gateways when
// only a gateway exists. Every target here takes the `create` search flag (agentVaultCreateIntentSearchParams), which
// useOpenAgentVaultSetupStep relies on.
export const getAgentVaultSetupStepLink = (
  step: AgentVaultSetupStep,
  orgId: string,
  projectId: string,
  progress: Pick<TAgentVaultSetupProgress, "hasProxy" | "hasMcpGateway" | "newestBundle">
) => {
  const newestBundleId = progress.newestBundle?.id;
  if (step === AgentVaultSetupStep.Proxy && progress.hasMcpGateway && !progress.hasProxy)
    return linkOptions({
      to: "/organizations/$orgId/projects/agent-vault/$projectId/mcp-gateways",
      params: { orgId, projectId }
    });
  if (step === AgentVaultSetupStep.Proxy)
    return linkOptions({
      to: "/organizations/$orgId/projects/agent-vault/$projectId/proxies",
      params: { orgId, projectId }
    });
  if (step === AgentVaultSetupStep.Service && newestBundleId)
    return linkOptions({
      to: "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId",
      params: { orgId, projectId, accessBundleId: newestBundleId }
    });
  if (step === AgentVaultSetupStep.Session)
    return linkOptions({
      to: "/organizations/$orgId/projects/agent-vault/$projectId/sessions",
      params: { orgId, projectId }
    });
  return linkOptions({
    to: "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles",
    params: { orgId, projectId }
  });
};

// A created-but-unconnected proxy or MCP gateway has nothing left to create, so its step only opens the page.
export const doesAgentVaultSetupStepOpenCreate = (
  step: AgentVaultSetupStep,
  progress: Pick<TAgentVaultSetupProgress, "hasProxy" | "hasMcpGateway">
) => step !== AgentVaultSetupStep.Proxy || (!progress.hasProxy && !progress.hasMcpGateway);
