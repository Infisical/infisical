import { AxiosRequestConfig } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { getMissingGatewayMessage, TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { request } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";
import { blockLocalAndPrivateIpAddresses, buildSsrfSafeAgent } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { F5BigIpConnectionMethod } from "../../models/providers/f5-big-ip/f5-big-ip-connection-enums";
import { TF5BigIpConnectionConfig } from "../../models/providers/f5-big-ip/f5-big-ip-connection-types";
import { withGatewayHttpsProxy } from "../shared-gateway/gateway-request";

export const F5_BIG_IP_DEFAULT_PORT = 443;
export const F5_BIG_IP_LOGIN_PROVIDER = "tmos";

export const f5BigIpConnectionOption = () => {
  return {
    name: "F5 BIG-IP" as const,
    app: AppConnectionProvider.F5BigIp as const,
    methods: Object.values(F5BigIpConnectionMethod) as [F5BigIpConnectionMethod.BasicAuth]
  };
};

type TF5BigIpGatewayConnectionService = Pick<
  TGatewayConnectionService,
  "getPlatformConnectionDetailsByGatewayId" | "withProxy"
>;

type TF5BigIpLoginResponse = {
  token?: {
    token?: string;
    name?: string;
  };
};

export class F5BigIpClient {
  constructor(
    private readonly connection: {
      gatewayId?: string | null;
      credentials: TF5BigIpConnectionConfig["credentials"];
    },
    private readonly gatewayConnectionService: TF5BigIpGatewayConnectionService | undefined
  ) {}

  async validateCredentials() {
    const { hostname, port, username, password } = this.connection.credentials;

    const baseUrl = `https://${hostname}:${port ?? F5_BIG_IP_DEFAULT_PORT}`;

    let authToken: string | undefined;

    try {
      const loginData = await this.request<TF5BigIpLoginResponse>({
        method: "POST",
        url: `${baseUrl}/mgmt/shared/authn/login`,
        data: {
          username,
          password,
          loginProviderName: F5_BIG_IP_LOGIN_PROVIDER
        },
        headers: { "Content-Type": "application/json" }
      });

      authToken = loginData?.token?.token;

      if (!authToken) {
        throw new RuleViolationError({
          message: "Unable to validate connection: login did not return an auth token"
        });
      }

      await this.request({
        method: "GET",
        url: `${baseUrl}/mgmt/tm/sys/version`,
        headers: {
          "Content-Type": "application/json",
          "X-F5-Auth-Token": authToken
        }
      });
    } catch (error: unknown) {
      if (isBadRequestError(error)) {
        throw error;
      }
      throw new RuleViolationError({
        message: `Unable to validate connection: ${error instanceof Error ? error.message : "verify credentials and that the F5 BIG-IP is reachable"}`
      });
    } finally {
      if (authToken) {
        try {
          await this.request({
            method: "DELETE",
            url: `${baseUrl}/mgmt/shared/authz/tokens/${encodeURIComponent(authToken)}`,
            headers: {
              "Content-Type": "application/json",
              "X-F5-Auth-Token": authToken
            }
          });
        } catch {
          // Ignore logout errors
        }
      }
    }

    return this.connection.credentials;
  }

  /** Runs `operation` with a request function bound to the device, opening the gateway proxy once for all of it. */
  async execute<T>(
    operation: (makeRequest: <R>(requestCfg: AxiosRequestConfig) => Promise<R>) => Promise<T>
  ): Promise<T> {
    const { gatewayId, credentials } = this.connection;
    const { gatewayConnectionService } = this;
    const { hostname, port: credPort } = credentials;
    const port = credPort ?? F5_BIG_IP_DEFAULT_PORT;

    if (gatewayId) {
      // the service is optional on this client, but a pinned gateway must never fall through to
      // the direct-dial branch below, so a missing one is an error rather than a silent bypass
      if (!gatewayConnectionService) {
        throw new RuleViolationError({ message: getMissingGatewayMessage(gatewayId) });
      }

      await blockLocalAndPrivateIpAddresses(`https://${hostname}`, true);

      return withGatewayHttpsProxy(
        {
          gatewayId,
          hostname,
          port,
          tls: { ca: credentials.sslCertificate, rejectUnauthorized: credentials.sslRejectUnauthorized }
        },
        gatewayConnectionService,
        (send) =>
          operation(
            async <R>(requestCfg: AxiosRequestConfig) => (await send<R>({ ...requestCfg, maxRedirects: 0 })).data
          )
      );
    }

    const httpsAgent = await buildSsrfSafeAgent(`https://${hostname}:${port}`, {
      ca: credentials.sslCertificate,
      rejectUnauthorized: credentials.sslRejectUnauthorized,
      servername: hostname
    });

    const makeRequest = async <R>(requestCfg: AxiosRequestConfig): Promise<R> => {
      const resp = await request.request<R>({
        ...requestCfg,
        httpsAgent,
        maxRedirects: 0
      });
      return resp.data;
    };

    return operation(makeRequest);
  }

  /** Sends one request, opening the gateway proxy for it alone. */
  private async request<T>(requestConfig: AxiosRequestConfig): Promise<T> {
    return this.execute((makeRequest) => makeRequest<T>(requestConfig));
  }
}
