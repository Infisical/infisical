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

export const smbConnectionOption = () => {
  return {
    name: "Windows (SMB)" as const,
    app: AppConnectionProvider.SMB as const,
    methods: Object.values(SmbConnectionMethod) as [SmbConnectionMethod.Credentials]
  };
};

export type TSmbClientDeps = {
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

/** Reaches one SMB connection's Windows host, directly or through its gateway. */
export class SmbClient {
  constructor(
    private readonly connection: TSmbConnectionConfig,
    private readonly deps: TSmbClientDeps
  ) {}

  /**
   * Runs `operation` with the host and port to dial: the gateway's local proxy when the connection uses one,
   * otherwise the host itself and its checked address.
   */
  async executeWithPotentialGateway<T>(
    operation: (targetHost: string, targetPort: number, targetAddress?: string) => Promise<T>
  ): Promise<T> {
    const { gatewayConnectionService, gatewayRoutingService } = this.deps;
    const { gatewayId: directGatewayId, gatewayPoolId, credentials } = this.connection;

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
        throw new RuleViolationError({
          message: "Unable to connect to gateway, no platform connection details found"
        });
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
  }

  async validateCredentials() {
    const { credentials } = this.connection;
    try {
      await this.executeWithPotentialGateway(async (targetHost, targetPort, targetAddress) => {
        await verifyWindowsCredentials(
          targetHost,
          targetPort,
          credentials.username,
          credentials.password,
          credentials.domain,
          targetAddress
        );
      });

      return credentials;
    } catch (error) {
      throw new RuleViolationError({
        message: `Unable to validate connection: ${(error as Error)?.message ?? "verify credentials"}`
      });
    }
  }
}
