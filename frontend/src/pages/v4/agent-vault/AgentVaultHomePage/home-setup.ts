import { mcpAppUnavailableReason } from "@app/components/agent-vault/mcpAppAvailability";
import { servesMcpGatewayTools } from "@app/components/agent-vault/service-sheet/serviceSchema";
import {
  ServiceConnection,
  serviceConnectionOf
} from "@app/components/agent-vault/serviceConnection";
import { AgentVaultServiceType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultProxy, TAgentVaultService } from "@app/hooks/api/agentVault/types";

export enum HomeStep {
  AddService = "add-service",
  SignIn = "sign-in",
  ConnectAgent = "connect-agent"
}

export enum HomeStepState {
  Done = "done",
  Open = "open",
  // Shown by title only: something above it has to happen first.
  Later = "later"
}

export enum ProxyState {
  /** The caller's role can't read proxies, so nothing is said about them. */
  Unknown = "unknown",
  None = "none",
  NotStarted = "not-started",
  Unreachable = "unreachable",
  Healthy = "healthy"
}

export const proxyStateOf = (proxies?: Pick<TAgentVaultProxy, "heartbeat" | "isHealthy">[]) => {
  if (!proxies) return ProxyState.Unknown;
  if (!proxies.length) return ProxyState.None;
  if (proxies.some((proxy) => proxy.isHealthy)) return ProxyState.Healthy;
  // The heartbeat is the last one ever seen, so it only tells a proxy that stopped from one that never started.
  return proxies.some((proxy) => proxy.heartbeat) ? ProxyState.Unreachable : ProxyState.NotStarted;
};

/** A session can be created before its proxy runs, so only a project without one holds it back. */
export const canStartSessionWith = (state: ProxyState) => state !== ProxyState.None;

export type THomeSetupStep = { step: HomeStep; state: HomeStepState };

// MCP gateways serve MCP services over streamable HTTP, and PostgreSQL and CockroachDB services left available
// through MCP gateways. Everything else goes through a proxy.
export const isUsableByApps = (service: TAgentVaultService) =>
  (service.type === AgentVaultServiceType.Mcp || servesMcpGatewayTools(service.type)) &&
  mcpAppUnavailableReason(service) === null;

const needsOwnSignIn = (service: TAgentVaultService) => {
  const connection = serviceConnectionOf(service);
  return (
    connection === ServiceConnection.NotConnected || connection === ServiceConnection.NeedsReconnect
  );
};

/** What stands between the caller and an agent with something to use, from the services and skills they reach. */
export const homeSetupOf = ({
  services,
  hasSkills,
  canAddServices
}: {
  services: TAgentVaultService[];
  hasSkills: boolean;
  canAddServices: boolean;
}) => {
  const toSignIn = services.filter(needsOwnSignIn);
  const unavailable = services.filter(
    (service) => serviceConnectionOf(service) === ServiceConnection.Unavailable
  );
  const hasReadyService = services.length > toSignIn.length + unavailable.length;
  // A session can run on skills alone, but an account the caller can still connect comes first.
  const canConnectAgent = hasReadyService || (hasSkills && !toSignIn.length);

  const steps: THomeSetupStep[] = [];
  if (canAddServices)
    steps.push({
      step: HomeStep.AddService,
      state: services.length ? HomeStepState.Done : HomeStepState.Open
    });
  // Only whoever manages services can fix a shared sign-in, so it is no step for anyone else.
  if (toSignIn.length || (canAddServices && unavailable.length))
    steps.push({ step: HomeStep.SignIn, state: HomeStepState.Open });
  if (canAddServices || services.length || hasSkills)
    steps.push({
      step: HomeStep.ConnectAgent,
      state: canConnectAgent ? HomeStepState.Open : HomeStepState.Later
    });

  return { steps, toSignIn, unavailable, hasAppService: services.some(isUsableByApps) };
};
