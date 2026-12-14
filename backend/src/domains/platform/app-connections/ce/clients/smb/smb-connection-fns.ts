import { RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayProxyProtocol,
  TGatewayConnectionService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { verifyWindowsCredentials } from "@app/lib/smb-rpc";
import { blockLocalAndPrivateIpAddresses, pickValidatedAddress, validateAndPinUrl } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { SmbConnectionMethod } from "../../models/providers/smb/smb-connection-enums";
import { TSmbConnectionConfig } from "../../models/providers/smb/smb-connection-types";

export const getSmbConnectionListItem = () => {
  return {
    name: "Windows (SMB)" as const,
    app: AppConnectionProvider.SMB as const,
    methods: Object.values(SmbConnectionMethod) as [SmbConnectionMethod.Credentials]
  };
};

export const executeSmbWithPotentialGateway = async <T>(
  config: TSmbConnectionConfig,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  operation: (targetHost: string, targetPort: number, targetAddress?: string) => Promise<T>,
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
): Promise<T> => {
  const { gatewayId: directGatewayId, gatewayPoolId, credentials } = config;

  if (gatewayPoolId && !gatewayRoutingService) {
    throw new RuleViolationError({
      message: "Pool-backed connections require gatewayRoutingService at the call site"
    });
  }
  const gatewayId =
    gatewayPoolId && gatewayRoutingService
      ? await gatewayRoutingService.resolveEffectiveGatewayId({ gatewayId: directGatewayId, gatewayPoolId })
      : directGatewayId;

  if (gatewayId) {
    await blockLocalAndPrivateIpAddresses(`smb://${credentials.host}:${credentials.port}`, true);

    const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: credentials.host,
      targetPort: credentials.port
    });

    if (!platformConnectionDetails) {
      throw new RuleViolationError({ message: "Unable to connect to gateway, no platform connection details found" });
    }

    return gatewayConnectionService.withProxy(
      async (proxyPort) => {
        return operation("localhost", proxyPort);
      },
      {
        protocol: GatewayProxyProtocol.Tcp,
        ...platformConnectionDetails
      }
    );
  }

  // Non-gateway path - direct connection
  const validated = await validateAndPinUrl(`smb://${credentials.host}:${credentials.port}`);
  const targetAddress = validated ? await pickValidatedAddress(validated, credentials.port) : undefined;
  return operation(credentials.host, credentials.port, targetAddress);
};

export const validateSmbConnectionCredentials = async (
  config: TSmbConnectionConfig,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">
) => {
  try {
    await executeSmbWithPotentialGateway(
      config,
      gatewayConnectionService,
      async (targetHost, targetPort, targetAddress) => {
        await verifyWindowsCredentials(
          targetHost,
          targetPort,
          config.credentials.username,
          config.credentials.password,
          config.credentials.domain,
          targetAddress
        );
      }
    );

    return config.credentials;
  } catch (error) {
    throw new RuleViolationError({
      message: `Unable to validate connection: ${(error as Error)?.message ?? "verify credentials"}`
    });
  }
};
