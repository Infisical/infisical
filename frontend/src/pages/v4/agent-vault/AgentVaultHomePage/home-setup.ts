import { mcpAppUnavailableReason } from "@app/components/agent-vault/mcpAppAvailability";
import {
  ServiceConnection,
  serviceConnectionOf
} from "@app/components/agent-vault/serviceConnection";
import { AgentVaultServiceType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";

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

export type THomeSetupStep = { step: HomeStep; state: HomeStepState };

// MCP gateways serve only MCP services, and only over streamable HTTP. Everything else goes through a proxy.
export const isUsableByApps = (service: TAgentVaultService) =>
  service.type === AgentVaultServiceType.Mcp && mcpAppUnavailableReason(service) === null;

const needsOwnSignIn = (service: TAgentVaultService) => {
  const connection = serviceConnectionOf(service);
  return (
    connection === ServiceConnection.NotConnected || connection === ServiceConnection.NeedsReconnect
  );
};

/** What stands between the caller and an agent that can use their services, from the services they reach. */
export const homeSetupOf = ({
  services,
  canAddServices
}: {
  services: TAgentVaultService[];
  canAddServices: boolean;
}) => {
  const toSignIn = services.filter(needsOwnSignIn);
  const unavailable = services.filter(
    (service) => serviceConnectionOf(service) === ServiceConnection.Unavailable
  );
  const hasReadyService = services.length > toSignIn.length + unavailable.length;

  const steps: THomeSetupStep[] = [];
  if (canAddServices)
    steps.push({
      step: HomeStep.AddService,
      state: services.length ? HomeStepState.Done : HomeStepState.Open
    });
  if (toSignIn.length || unavailable.length)
    steps.push({ step: HomeStep.SignIn, state: HomeStepState.Open });
  if (canAddServices || services.length)
    steps.push({
      step: HomeStep.ConnectAgent,
      state: hasReadyService ? HomeStepState.Open : HomeStepState.Later
    });

  return { steps, toSignIn, unavailable, hasAppService: services.some(isUsableByApps) };
};
