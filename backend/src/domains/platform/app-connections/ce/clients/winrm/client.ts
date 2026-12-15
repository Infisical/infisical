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

export type TWinRMTarget = {
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  credentials: TWinRMCredentials;
};

export const winRMConnectionOption = () => ({
  name: "Windows (WinRM)" as const,
  app: AppConnectionProvider.WinRM as const,
  methods: Object.values(WinRMConnectionMethod) as [WinRMConnectionMethod.UsernamePassword]
});

/** Runs WinRM operations on one host through the gateway that reaches it. */
export class WinRMClient {
  constructor(
    private readonly target: TWinRMTarget,
    private readonly deps: TWinRMGatewayDeps
  ) {}

  /**
   * Runs a single WinRM operation on the gateway that sits inside the customer
   * network. Node cannot perform WinRM message sealing, so delivery always runs on
   * the gateway (Go/masterzen) and a gateway is always required for this connection.
   * The target host/port travel in the signed routing extension; only the transport
   * flags and operation payload go in the request body.
   */
  async execute<T>(args: { endpoint: WinRmRpcEndpoint; params?: Record<string, unknown> }): Promise<T> {
    const { gatewayConnectionService, gatewayRoutingService } = this.deps;
    const { credentials } = this.target;

    if (this.target.gatewayPoolId && !gatewayRoutingService) {
      throw new ExternalSystemError({
        message: "Pool-backed connections require gatewayRoutingService at the call site"
      });
    }

    const gatewayId =
      this.target.gatewayPoolId && gatewayRoutingService
        ? await gatewayRoutingService.resolveEffectiveGatewayId({
            gatewayId: this.target.gatewayId,
            gatewayPoolId: this.target.gatewayPoolId
          })
        : this.target.gatewayId;

    if (!gatewayId) {
      throw new RuleViolationError({
        message: "Windows (WinRM) connections require a gateway to reach the host."
      });
    }

    await blockLocalAndPrivateIpAddresses(`winrm://${credentials.host}:${credentials.port}`, true);

    const connectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: credentials.host,
      targetPort: credentials.port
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
            username: credentials.username,
            password: credentials.password,
            params: {
              useHttps: credentials.sslEnabled ?? false,
              insecure: credentials.sslEnabled ? credentials.sslRejectUnauthorized === false : false,
              ...(credentials.sslEnabled && credentials.sslCertificate
                ? { caCertificate: credentials.sslCertificate }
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
  }

  async validateCredentials() {
    try {
      await this.execute<{ ok: boolean }>({ endpoint: WinRmRpcEndpoint.Test });

      return this.target.credentials;
    } catch (error) {
      throw new RuleViolationError({
        message: `Unable to validate connection: ${
          (error as Error)?.message?.replaceAll(this.target.credentials.password, "********************") ??
          "verify credentials"
        }`
      });
    }
  }
}
