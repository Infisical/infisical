import { RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayConfigNotFoundError,
  GatewayProxyProtocol,
  TestConnectionResponse,
  TGatewayConnectionService,
  TGetPlatformConnectionDetailsInput,
  TSqlRpcResponse
} from "@app/domains/platform/gateway/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

type TGatewayDep = Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent">;

export const PAM_GATEWAY_UNREACHABLE_MESSAGE = "The gateway could not be reached";

// Connecting records a transport and every heartbeat stores capabilities, so a gateway with neither never connected.
export const hasPamGatewayNeverConnected = (gateway: {
  relayId?: string | null;
  directAddress?: string | null;
  heartbeat?: Date | null;
  directHeartbeat?: Date | null;
  capabilities?: unknown;
}) =>
  !gateway.relayId &&
  !gateway.directAddress &&
  !gateway.heartbeat &&
  !gateway.directHeartbeat &&
  (gateway.capabilities === null || gateway.capabilities === undefined);

export const pamGatewayNeverConnectedMessage = (gatewayName: string) =>
  `Gateway '${gatewayName}' has never connected to Infisical. Start the gateway and try again.`;

// An org that never connected a gateway gets an internal lookup error naming the org; say what the user sees instead.
export const getPamPlatformConnectionDetails = async (
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId">,
  input: TGetPlatformConnectionDetailsInput
) => {
  try {
    return await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId(input);
  } catch (err) {
    if (err instanceof GatewayConfigNotFoundError) {
      throw new RuleViolationError({ message: PAM_GATEWAY_UNREACHABLE_MESSAGE, cause: err });
    }
    throw err;
  }
};

// runs a connection test against the target via the gateway's test-connection handler
export const testConnectionWithGateway = async (
  targetHost: string,
  targetPort: number,
  gatewayId: string,
  gatewayConnectionService: TGatewayDep,
  request: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
  additionalTargetPorts?: number[]
): Promise<TestConnectionResponse | null> => {
  const [host] = await verifyHostInputValidity({ host: targetHost, isGateway: true, isDynamicSecret: false });

  try {
    const platform = await getPamPlatformConnectionDetails(gatewayConnectionService, {
      gatewayId,
      targetHost: host,
      targetPort,
      additionalTargetPorts
    });
    if (!platform) return null;

    return await gatewayConnectionService.withProxy(
      (proxyPort) =>
        gatewayConnectionService.agent.testConnection({ port: proxyPort, body: request, timeoutMs, signal }),
      {
        protocol: GatewayProxyProtocol.ConnectionTest,
        ...platform
      }
    );
  } catch {
    return null;
  }
};

export const testBuiltConnectionWithGateway = async (
  test: { host: string; port: number; request: Record<string, unknown>; additionalPorts?: number[] },
  gatewayId: string,
  gatewayConnectionService: TGatewayDep,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<TestConnectionResponse | null> =>
  testConnectionWithGateway(
    test.host,
    test.port,
    gatewayId,
    gatewayConnectionService,
    test.request,
    timeoutMs,
    signal,
    test.additionalPorts
  );

export const rotateSqlCredentialWithGateway = async (
  targetHost: string,
  targetPort: number,
  gatewayId: string,
  gatewayConnectionService: TGatewayDep,
  request: Record<string, unknown>,
  timeoutMs: number
): Promise<TSqlRpcResponse> => {
  const [host] = await verifyHostInputValidity({ host: targetHost, isGateway: true, isDynamicSecret: false });

  const platform = await getPamPlatformConnectionDetails(gatewayConnectionService, {
    gatewayId,
    targetHost: host,
    targetPort
  });
  if (!platform) {
    throw new BadRequestError({ message: "Unable to reach the gateway for this account" });
  }

  return gatewayConnectionService.withProxy(
    (proxyPort) => gatewayConnectionService.agent.sqlRotateCredential({ port: proxyPort, body: request, timeoutMs }),
    {
      protocol: GatewayProxyProtocol.Sql,
      ...platform
    }
  );
};
