import { WinRmRpcEndpoint, WinRmRunCommandResult } from "@app/domains/platform/gateway/ce/module";
import { executeWinRMGatewayOperation } from "@app/services/app-connection/winrm";

import { PkiSyncError } from "./pki-sync-errors";
import {
  HOST_COMMAND_TIMEOUT_MS,
  HostCommandKind,
  renderHostCommandContext,
  THostCommandContext,
  THostCommandExecutionResult,
  toPowerShellLiteral
} from "./pki-sync-host-command-fns";
import { describeHostFailure, resolveGatewayLabel, withReachabilityDeadline } from "./pki-sync-host-error-fns";
import { TPkiSyncWithCredentials } from "./pki-sync-types";
import { buildWinRMTarget, TGatewayServices, TWinRMSyncTarget } from "./pki-sync-winrm-target-fns";

export const executeWinRMHostCommand = async (
  kind: HostCommandKind,
  plan: { command: string; context: THostCommandContext },
  target: TWinRMSyncTarget,
  gatewayDeps: Parameters<typeof executeWinRMGatewayOperation>[1]
): Promise<THostCommandExecutionResult> => {
  const result = await executeWinRMGatewayOperation<WinRmRunCommandResult>(
    {
      ...target,
      endpoint: WinRmRpcEndpoint.RunCommand,
      params: {
        command: renderHostCommandContext(plan.command, plan.context, toPowerShellLiteral),
        timeoutMs: HOST_COMMAND_TIMEOUT_MS[kind]
      }
    },
    gatewayDeps
  );
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
};

export const testWinRMReachability = async (
  pkiSync: TPkiSyncWithCredentials,
  gatewayDeps: TGatewayServices,
  getHost: (target: TWinRMSyncTarget) => string | undefined
): Promise<void> => {
  const target = await buildWinRMTarget(pkiSync, gatewayDeps);

  try {
    await withReachabilityDeadline(() =>
      executeWinRMGatewayOperation({ ...target, endpoint: WinRmRpcEndpoint.Test }, gatewayDeps)
    );
  } catch (err) {
    const gatewayLabel = await resolveGatewayLabel(gatewayDeps.gatewayReadService, target.gatewayId);
    throw new PkiSyncError({
      shouldRetry: false,
      message: describeHostFailure({ error: err, host: getHost(target), gatewayLabel, transport: "WinRM" })
    });
  }
};
