import { RuleViolationError } from "@app/domains/lib/errors";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { withGatewayV2Proxy } from "@app/lib/gateway-v2/gateway-v2";
import { GatewayProxyProtocol } from "@app/lib/gateway-v2/types";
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
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
  operation: (targetHost: string, targetPort: number, targetAddress?: string) => Promise<T>,
  gatewayPoolService?: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
): Promise<T> => {
  const { gatewayId: directGatewayId, gatewayPoolId, credentials } = config;

  if (gatewayPoolId && !gatewayPoolService) {
    throw new RuleViolationError({
      message: "Pool-backed connections require gatewayPoolService at the call site"
    });
  }
  const gatewayId =
    gatewayPoolId && gatewayPoolService
      ? await gatewayPoolService.resolveEffectiveGatewayId({ gatewayId: directGatewayId, gatewayPoolId })
      : directGatewayId;

  if (gatewayId) {
    await blockLocalAndPrivateIpAddresses(`smb://${credentials.host}:${credentials.port}`, true);

    const platformConnectionDetails = await gatewayV2Service.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: credentials.host,
      targetPort: credentials.port
    });

    if (!platformConnectionDetails) {
      throw new RuleViolationError({ message: "Unable to connect to gateway, no platform connection details found" });
    }

    return withGatewayV2Proxy(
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
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">
) => {
  try {
    await executeSmbWithPotentialGateway(config, gatewayV2Service, async (targetHost, targetPort, targetAddress) => {
      await verifyWindowsCredentials(
        targetHost,
        targetPort,
        config.credentials.username,
        config.credentials.password,
        config.credentials.domain,
        targetAddress
      );
    });

    return config.credentials;
  } catch (error) {
    throw new RuleViolationError({
      message: `Unable to validate connection: ${(error as Error)?.message ?? "verify credentials"}`
    });
  }
};
