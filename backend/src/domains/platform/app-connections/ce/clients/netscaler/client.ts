import { AxiosRequestConfig } from "axios";
import https from "https";

import { RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayProxyProtocol,
  getMissingGatewayMessage,
  TGatewayConnectionService
} from "@app/domains/platform/gateway/ce/module";
import { request } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { NetScalerConnectionMethod } from "../../models/providers/netscaler/netscaler-connection-enums";
import { TNetScalerConnectionConfig } from "../../models/providers/netscaler/netscaler-connection-types";

const netScalerTlsOptions = (credentials: { sslRejectUnauthorized?: boolean; sslCertificate?: string }) => ({
  rejectUnauthorized: credentials.sslRejectUnauthorized,
  ca: credentials.sslCertificate ? [credentials.sslCertificate] : undefined
});

export const netScalerConnectionOption = () => {
  return {
    name: "NetScaler" as const,
    app: AppConnectionProvider.NetScaler as const,
    methods: Object.values(NetScalerConnectionMethod) as [NetScalerConnectionMethod.BasicAuth]
  };
};

type TNetScalerGatewayConnectionService = Pick<
  TGatewayConnectionService,
  "getPlatformConnectionDetailsByGatewayId" | "withProxy"
>;

/** Talks to the NetScaler NITRO API with one connection's credentials, through its gateway when it has one. */
export class NetScalerClient {
  constructor(
    private readonly connection: {
      gatewayId?: string | null;
      credentials: TNetScalerConnectionConfig["credentials"];
    },
    private readonly gatewayConnectionService: TNetScalerGatewayConnectionService | undefined
  ) {}

  async validateCredentials() {
    const { hostname, port, username, password } = this.connection.credentials;

    const baseUrl = `https://${hostname}:${port ?? 443}/nitro/v1/config`;

    let sessionId: string | undefined;

    try {
      const loginData = await this.request<{ sessionid?: string }>({
        method: "POST",
        url: `${baseUrl}/login`,
        data: { login: { username, password } },
        headers: { "Content-Type": "application/json" }
      });

      sessionId = loginData?.sessionid;

      if (!sessionId) {
        throw new RuleViolationError({
          message: "Unable to validate connection: login did not return a session ID"
        });
      }
    } catch (error: unknown) {
      if (isBadRequestError(error)) {
        throw error;
      }
      throw new RuleViolationError({
        message: `Unable to validate connection: ${error instanceof Error ? error.message : "verify credentials and that the NetScaler is reachable"}`
      });
    } finally {
      if (sessionId) {
        try {
          await this.request({
            method: "POST",
            url: `${baseUrl}/logout`,
            data: { logout: {} },
            headers: {
              "Content-Type": "application/json",
              Cookie: `NITRO_AUTH_TOKEN=${sessionId}`
            }
          });
        } catch {
          // Ignore logout errors
        }
      }
    }

    return this.connection.credentials;
  }

  /** Runs `operation` with a request function bound to the appliance, opening the gateway proxy once for all of it. */
  async execute<T>(
    operation: (makeRequest: <R>(requestCfg: AxiosRequestConfig) => Promise<R>) => Promise<T>
  ): Promise<T> {
    const { gatewayId, credentials } = this.connection;
    const { gatewayConnectionService } = this;
    const { hostname, port: credPort } = credentials;
    const port = credPort ?? 443;

    if (gatewayId) {
      // the service is optional on this client, but a pinned gateway must never fall through to
      // the direct-dial branch below, so a missing one is an error rather than a silent bypass
      if (!gatewayConnectionService) {
        throw new RuleViolationError({ message: getMissingGatewayMessage(gatewayId) });
      }

      await blockLocalAndPrivateIpAddresses(`https://${hostname}`, true);

      const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
        gatewayId,
        targetHost: hostname,
        targetPort: port
      });

      if (!platformConnectionDetails) {
        throw new RuleViolationError({ message: "Unable to connect to gateway, no platform connection details found" });
      }

      return gatewayConnectionService.withProxy(
        async (proxyPort) => {
          const httpsAgent = new https.Agent({
            ...getTlsServerNameOptions(hostname),
            rejectUnauthorized: credentials.sslRejectUnauthorized,
            ca: credentials.sslCertificate ? [credentials.sslCertificate] : undefined
          });

          const proxyBaseUrl = `https://localhost:${proxyPort}`;
          const targetBaseUrl = `https://${hostname}:${port}`;

          const makeRequest = async <R>(requestCfg: AxiosRequestConfig): Promise<R> => {
            const resp = await request.request<R>({
              ...requestCfg,
              url: requestCfg.url?.replace(targetBaseUrl, proxyBaseUrl),
              headers: {
                ...requestCfg.headers,
                Host: hostname
              },
              httpsAgent
            });
            return resp.data;
          };

          return operation(makeRequest);
        },
        {
          protocol: GatewayProxyProtocol.Tcp,
          ...platformConnectionDetails
        }
      );
    }

    await blockLocalAndPrivateIpAddresses(`https://${hostname}`, false);

    const makeRequest = async <R>(requestCfg: AxiosRequestConfig): Promise<R> => {
      const resp = await safeRequest.request<R>({
        ...requestCfg,
        url: requestCfg.url as string,
        ...netScalerTlsOptions(credentials)
      });
      return resp.data;
    };

    return operation(makeRequest);
  }

  /** Sends one request, opening the gateway proxy for it alone. */
  private async request<T>(requestConfig: AxiosRequestConfig): Promise<T> {
    const { gatewayId, credentials } = this.connection;
    const gatewayConnectionService = this.gatewayConnectionService as TNetScalerGatewayConnectionService;
    const { hostname, port: credPort } = credentials;
    const port = credPort ?? 443;

    if (gatewayId) {
      await blockLocalAndPrivateIpAddresses(`https://${hostname}`, true);

      const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
        gatewayId,
        targetHost: hostname,
        targetPort: port
      });

      if (!platformConnectionDetails) {
        throw new RuleViolationError({ message: "Unable to connect to gateway, no platform connection details found" });
      }

      return gatewayConnectionService.withProxy(
        async (proxyPort) => {
          const httpsAgent = new https.Agent({
            ...getTlsServerNameOptions(hostname),
            rejectUnauthorized: credentials.sslRejectUnauthorized,
            ca: credentials.sslCertificate ? [credentials.sslCertificate] : undefined
          });

          const proxyUrl = `https://localhost:${proxyPort}`;
          const finalRequestConfig: AxiosRequestConfig = {
            ...requestConfig,
            url: requestConfig.url?.replace(`https://${hostname}:${port}`, proxyUrl),
            headers: {
              ...requestConfig.headers,
              Host: hostname
            },
            httpsAgent
          };

          const resp = await request.request<T>(finalRequestConfig);
          return resp.data;
        },
        {
          protocol: GatewayProxyProtocol.Tcp,
          ...platformConnectionDetails
        }
      );
    }

    await blockLocalAndPrivateIpAddresses(`https://${hostname}`, false);

    const resp = await safeRequest.request<T>({
      ...requestConfig,
      url: requestConfig.url as string,
      ...netScalerTlsOptions(credentials)
    });
    return resp.data;
  }
}
