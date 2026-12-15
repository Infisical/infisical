import { AxiosError, AxiosRequestConfig, AxiosResponse } from "axios";
import https from "https";
import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";
import { GatewayProxyProtocol, TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { request } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { VenafiTppConnectionMethod } from "../../models/providers/venafi-tpp/venafi-tpp-connection-enums";

type TVenafiTppCredentials = {
  tppUrl: string;
  clientId: string;
  username: string;
  password: string;
};

type TVenafiTppOAuthResponse = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  expires: number;
  token_type: string;
  scope: string;
  identity: string;
};

/**
 * Normalizes the TPP base URL by removing trailing slashes
 */
const normalizeTppUrl = (tppUrl: string): string => {
  return tppUrl.replace(new RE2("\\/+$"), "");
};

export const venafiTppHeaders = (accessToken: string) => ({
  Authorization: `Bearer ${accessToken}`,
  "Content-Type": "application/json"
});

export const venafiTppConnectionOption = () => {
  return {
    name: "Venafi TPP" as const,
    app: AppConnectionProvider.VenafiTpp as const,
    methods: Object.values(VenafiTppConnectionMethod) as [VenafiTppConnectionMethod.OAuth]
  };
};

type TVenafiTppClientConnection = { gatewayId?: string | null; credentials: TVenafiTppCredentials };

/** Talks to a Venafi TPP server as one connection, through its gateway when it has one. */
export class VenafiTppClient {
  constructor(
    private readonly connection: TVenafiTppClientConnection,
    private readonly gatewayConnectionService: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >
  ) {}

  /**
   * Issues an HTTP request to the Venafi TPP server, routing through the configured
   * gateway transport when the connection has a gatewayId set.
   */
  async request<T>(requestConfig: AxiosRequestConfig): Promise<AxiosResponse<T>> {
    const { gatewayId } = this.connection;
    const { gatewayConnectionService } = this;

    const url = new URL(requestConfig.url as string);
    await blockLocalAndPrivateIpAddresses(url.toString(), Boolean(gatewayId));

    if (!gatewayId) {
      return safeRequest.request({ ...requestConfig, url: requestConfig.url as string });
    }

    const [targetHost] = await verifyHostInputValidity({ host: url.hostname, isGateway: true, isDynamicSecret: false });
    // eslint-disable-next-line no-nested-ternary
    const targetPort = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;

    const gatewayConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost,
      targetPort
    });

    if (!gatewayConnectionDetails) {
      throw new RuleViolationError({
        message: "Venafi TPP connections only support v2 gateways. Please attach a v2 gateway to this connection."
      });
    }

    return gatewayConnectionService.withProxy(
      async (proxyPort) => {
        const isHttps = url.protocol === "https:";
        url.host = `localhost:${proxyPort}`;

        const finalRequestConfig: AxiosRequestConfig = {
          ...requestConfig,
          url: url.toString(),
          headers: {
            ...requestConfig.headers,
            Host: targetHost
          },
          ...(isHttps && {
            httpsAgent: new https.Agent({
              ...getTlsServerNameOptions(targetHost)
            })
          })
        };

        try {
          return await request.request(finalRequestConfig);
        } catch (error) {
          if (error instanceof AxiosError) {
            logger.error(
              { message: error.message, data: (error.response as undefined | { data: unknown })?.data },
              "Error during Venafi TPP gateway request:"
            );
          }
          throw error;
        }
      },
      {
        protocol: GatewayProxyProtocol.Tcp,
        ...gatewayConnectionDetails
      }
    );
  }

  /**
   * Authenticates with Venafi TPP via OAuth and returns an access token.
   */
  async authenticate(): Promise<TVenafiTppOAuthResponse> {
    const { tppUrl, clientId, username, password } = this.connection.credentials;
    const baseUrl = normalizeTppUrl(tppUrl);

    logger.info("Venafi TPP: Authenticating via OAuth token endpoint");

    const { data } = await this.request<TVenafiTppOAuthResponse>({
      method: "POST",
      url: `${baseUrl}/vedauth/authorize/oauth`,
      data: {
        client_id: clientId,
        username,
        password,
        scope: "certificate:manage,discover,revoke;configuration"
      }
    });

    logger.info("Venafi TPP: Successfully obtained access token");

    return data;
  }

  /**
   * Revokes a Venafi TPP access token.
   */
  async revokeToken(accessToken: string): Promise<void> {
    const baseUrl = normalizeTppUrl(this.connection.credentials.tppUrl);

    try {
      await this.request({
        method: "GET",
        url: `${baseUrl}/vedauth/revoke/token`,
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      });
      logger.info("Venafi TPP: Successfully revoked access token");
    } catch (error) {
      logger.warn(error, "Venafi TPP: Failed to revoke access token");
    }
  }

  async validateCredentials() {
    const { credentials } = this.connection;
    const { tppUrl } = credentials;

    logger.info({ tppUrl }, "Venafi TPP: Validating connection credentials");

    let accessToken: string | undefined;
    try {
      const authResponse = await this.authenticate();
      accessToken = authResponse.access_token;

      logger.info(
        {
          tppUrl,
          identity: authResponse.identity,
          scope: authResponse.scope
        },
        "Venafi TPP: Credential validation successful"
      );
    } catch (error: unknown) {
      if (isBadRequestError(error)) {
        throw error;
      }
      if (error instanceof AxiosError) {
        const statusCode = error.response?.status;
        const errorMessage =
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          (error.response?.data?.error_description as string) ||
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          (error.response?.data?.error as string) ||
          error.message;

        logger.error({ tppUrl, statusCode, errorMessage }, "Venafi TPP: Failed to validate credentials");

        throw new RuleViolationError({
          message: `Failed to validate Venafi TPP credentials: ${errorMessage}`
        });
      }
      logger.error(error, "Venafi TPP: Unexpected error during credential validation");
      throw new RuleViolationError({
        message: `Failed to validate Venafi TPP credentials: ${(error as Error)?.message || "Unknown error"}`
      });
    } finally {
      if (accessToken) {
        await this.revokeToken(accessToken);
      }
    }

    return credentials;
  }
}
