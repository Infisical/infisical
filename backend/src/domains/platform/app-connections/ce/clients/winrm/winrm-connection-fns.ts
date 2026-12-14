import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayProxyProtocol,
  TGatewayConnectionService,
  TGatewayRoutingService,
  WinRmRpcEndpoint
} from "@app/domains/platform/gateway/ce/module";
import { blockLocalAndPrivateIpAddresses } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { WinRMConnectionMethod } from "../../models/providers/winrm/winrm-connection-enums";
import { TWinRMConnectionConfig } from "../../models/providers/winrm/winrm-connection-types";

export type TWinRMGatewayDeps = {
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

export type TWinRMCredentials = {
  host: string;
  port: number;
  username: string;
  password: string;
  sslEnabled?: boolean;
  sslRejectUnauthorized?: boolean;
  sslCertificate?: string;
};

export const getWinRMConnectionListItem = () => ({
  name: "Windows (WinRM)" as const,
  app: AppConnectionProvider.WinRM as const,
  methods: Object.values(WinRMConnectionMethod) as [WinRMConnectionMethod.UsernamePassword]
});

/**
 * Runs a single WinRM operation on the gateway that sits inside the customer
 * network. Node cannot perform WinRM message sealing, so delivery always runs on
 * the gateway (Go/masterzen) and a gateway is always required for this connection.
 * The target host/port travel in the signed routing extension; only the transport
 * flags and operation payload go in the request body.
 */
export const executeWinRMGatewayOperation = async <T>(
  args: {
    gatewayId?: string | null;
    gatewayPoolId?: string | null;
    credentials: TWinRMCredentials;
    endpoint: WinRmRpcEndpoint;
    params?: Record<string, unknown>;
  },
  deps: TWinRMGatewayDeps
): Promise<T> => {
  const { gatewayConnectionService, gatewayRoutingService } = deps;

  if (args.gatewayPoolId && !gatewayRoutingService) {
    throw new ExternalSystemError({
      message: "Pool-backed connections require gatewayRoutingService at the call site"
    });
  }

  const gatewayId =
    args.gatewayPoolId && gatewayRoutingService
      ? await gatewayRoutingService.resolveEffectiveGatewayId({
          gatewayId: args.gatewayId,
          gatewayPoolId: args.gatewayPoolId
        })
      : args.gatewayId;

  if (!gatewayId) {
    throw new RuleViolationError({
      message: "Windows (WinRM) connections require a gateway to reach the host."
    });
  }

  await blockLocalAndPrivateIpAddresses(`winrm://${args.credentials.host}:${args.credentials.port}`, true);

  const connectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
    gatewayId,
    targetHost: args.credentials.host,
    targetPort: args.credentials.port
  });
  if (!connectionDetails) {
    throw new RuleViolationError({ message: "Unable to connect to gateway, no platform connection details found" });
  }

  const response = await gatewayConnectionService.withProxy(
    async (port) =>
      gatewayConnectionService.agent.winRm<T>({
        port,
        endpoint: args.endpoint,
        body: {
          username: args.credentials.username,
          password: args.credentials.password,
          params: {
            useHttps: args.credentials.sslEnabled ?? false,
            insecure: args.credentials.sslEnabled ? args.credentials.sslRejectUnauthorized === false : false,
            ...(args.credentials.sslEnabled && args.credentials.sslCertificate
              ? { caCertificate: args.credentials.sslCertificate }
              : {}),
            ...args.params
          }
        }
      }),
    {
      protocol: GatewayProxyProtocol.WinRm,
      ...connectionDetails
    }
  );

  if (!response.ok) {
    throw new RuleViolationError({ message: `WinRM gateway operation failed: ${response.errorMessage ?? ""}` });
  }
  return response.result;
};

export const validateWinRMConnectionCredentials = async (
  config: TWinRMConnectionConfig,
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >
) => {
  try {
    await executeWinRMGatewayOperation<{ ok: boolean }>(
      {
        gatewayId: config.gatewayId,
        gatewayPoolId: config.gatewayPoolId,
        credentials: config.credentials,
        endpoint: WinRmRpcEndpoint.Test
      },
      { gatewayConnectionService }
    );

    return config.credentials;
  } catch (error) {
    throw new RuleViolationError({
      message: `Unable to validate connection: ${
        (error as Error)?.message?.replaceAll(config.credentials.password, "********************") ??
        "verify credentials"
      }`
    });
  }
};
