import { AxiosRequestConfig, HttpStatusCode, isAxiosError } from "axios";
import net from "net";

import { RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayProxyProtocol,
  getMissingGatewayMessage,
  TGatewayConnectionService
} from "@app/domains/platform/gateway/ce/module";
import { isBadRequestError } from "@app/lib/errors/guards";
import { safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { RedfishConnectionMethod } from "../../models/providers/redfish/redfish-connection-enums";
import { TRedfishConnectionConfig } from "../../models/providers/redfish/redfish-connection-types";
import { redfishTlsErrorMessage } from "./errors";

export const REDFISH_DEFAULT_PORT = 443;
const REDFISH_REQUEST_TIMEOUT_MS = 30_000;
const REDFISH_ACCOUNTS_PATH = "/redfish/v1/AccountService/Accounts/";

export const redfishConnectionOption = () => {
  return {
    name: "Redfish" as const,
    app: AppConnectionProvider.Redfish as const,
    methods: Object.values(RedfishConnectionMethod) as [RedfishConnectionMethod.BasicAuth]
  };
};

// IPv6 literals must be bracketed in URLs and Host headers
export const toUrlHost = (hostname: string) => (net.isIPv6(hostname) ? `[${hostname}]` : hostname);

type TRedfishAccountCollection = {
  "@odata.id"?: string;
  Members?: { "@odata.id": string }[];
};

/** Calls one connection's Redfish service, directly or through its gateway. */
export class RedfishClient {
  constructor(
    private readonly connection: Pick<TRedfishConnectionConfig, "gatewayId" | "credentials">,
    private readonly gatewayConnectionService?: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >
  ) {}

  private get baseUrl() {
    const { credentials } = this.connection;
    return `https://${toUrlHost(credentials.hostname)}:${credentials.port ?? REDFISH_DEFAULT_PORT}`;
  }

  private get authHeaders() {
    const { username, password } = this.connection.credentials;
    return {
      Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
      Accept: "application/json",
      "OData-Version": "4.0"
    };
  }

  // requestCfg.url is a path relative to the Redfish service root (e.g. "/redfish/v1/Systems/1")
  async request<T>(requestCfg: AxiosRequestConfig): Promise<T> {
    const { gatewayConnectionService } = this;
    const { gatewayId, credentials } = this.connection;
    const { hostname } = credentials;
    const port = credentials.port ?? REDFISH_DEFAULT_PORT;

    const headers = { ...this.authHeaders, ...requestCfg.headers };
    const tlsOptions = {
      ca: credentials.sslCertificate,
      rejectUnauthorized: credentials.sslRejectUnauthorized,
      servername: hostname
    };

    if (gatewayId) {
      // a pinned gateway must never fall through to the direct-dial branch below
      if (!gatewayConnectionService) {
        throw new RuleViolationError({ message: getMissingGatewayMessage(gatewayId) });
      }

      const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
        gatewayId,
        targetHost: hostname,
        targetPort: port
      });

      if (!platformConnectionDetails) {
        throw new RuleViolationError({
          message: "Unable to connect to gateway, no platform connection details found"
        });
      }

      return gatewayConnectionService.withProxy(
        async (proxyPort) => {
          const resp = await safeRequest.request<T>({
            timeout: REDFISH_REQUEST_TIMEOUT_MS,
            ...requestCfg,
            ...tlsOptions,
            url: `https://localhost:${proxyPort}${requestCfg.url ?? ""}`,
            // safeRequest's cached agent keeps sockets alive, which would hold the tunnel open after the proxy closes
            headers: { ...headers, Host: toUrlHost(hostname), Connection: "close" },
            // the hop is the local gateway proxy, and the Redfish service it reaches sits in the gateway's network
            allowPrivateIps: true
          });
          return resp.data;
        },
        {
          protocol: GatewayProxyProtocol.Tcp,
          ...platformConnectionDetails
        }
      );
    }

    const resp = await safeRequest.request<T>({
      timeout: REDFISH_REQUEST_TIMEOUT_MS,
      ...requestCfg,
      ...tlsOptions,
      url: `${this.baseUrl}${requestCfg.url ?? ""}`,
      headers
    });
    return resp.data;
  }

  async validateCredentials() {
    const { hostname } = this.connection.credentials;

    let accounts: TRedfishAccountCollection;
    try {
      accounts = await this.request<TRedfishAccountCollection>({
        method: "GET",
        url: REDFISH_ACCOUNTS_PATH
      });
    } catch (error: unknown) {
      const tlsErrorMessage = redfishTlsErrorMessage(error, hostname);
      if (tlsErrorMessage) {
        throw new RuleViolationError({ message: `Unable to validate connection: ${tlsErrorMessage}` });
      }

      if (isBadRequestError(error)) throw error;

      if (isAxiosError(error)) {
        if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
          throw new RuleViolationError({
            message: `Unable to validate connection: Redfish service at '${hostname}' did not respond within ${REDFISH_REQUEST_TIMEOUT_MS / 1000} seconds.`
          });
        }
        if (error.response?.status === HttpStatusCode.Unauthorized) {
          throw new RuleViolationError({
            message: `Unable to validate connection: Redfish service at '${hostname}' rejected the username or password.`
          });
        }
        if (error.response?.status === HttpStatusCode.Forbidden) {
          throw new RuleViolationError({
            message: `Unable to validate connection: the account is not permitted to read accounts on '${hostname}'. Check the account's privileges.`
          });
        }
        if (error.response?.status === HttpStatusCode.NotFound) {
          throw new RuleViolationError({
            message: `Unable to validate connection: '${hostname}' does not expose the Redfish account service. Verify the hostname points to a server management controller with Redfish enabled.`
          });
        }
        if (error.response) {
          throw new RuleViolationError({
            message: `Unable to validate connection: Redfish service at '${hostname}' responded with status ${error.response.status}.`
          });
        }
      }

      throw new RuleViolationError({
        message: `Unable to validate connection: ${error instanceof Error ? error.message : `verify that Redfish service at '${hostname}' is reachable`}`
      });
    }

    if (!accounts || typeof accounts !== "object" || !Array.isArray(accounts.Members)) {
      throw new RuleViolationError({
        message: `Unable to validate connection: '${hostname}' did not return a valid Redfish response. Verify the hostname points to a server management controller with Redfish enabled.`
      });
    }

    return this.connection.credentials;
  }
}
