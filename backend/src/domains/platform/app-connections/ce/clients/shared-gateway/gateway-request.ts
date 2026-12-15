import { AxiosRequestConfig, AxiosResponse } from "axios";
import https from "https";

import { RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayProxyProtocol,
  TGatewayConnectionService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { request } from "@app/lib/config/request";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { getSharedHttpsAgent, safeRequest } from "@app/lib/validator/safe-request";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

/** Left out by callers that can't reach a gateway: a connection on a gateway or pool then refuses the request. */
export type TGatewayRequestDeps = {
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

type TGatewayRoute = { gatewayId?: string | null; gatewayPoolId?: string | null };

/** The gateway a request goes through, picking one from the pool. Null or undefined means direct. */
export const resolveRequestGatewayId = async (
  providerName: string,
  { gatewayId, gatewayPoolId }: TGatewayRoute,
  { gatewayConnectionService, gatewayRoutingService }: TGatewayRequestDeps
) => {
  if (gatewayPoolId && !gatewayRoutingService) {
    throw new RuleViolationError({
      message: `This ${providerName} connection uses a Gateway pool, which is not supported on this operation`
    });
  }

  const effectiveGatewayId =
    gatewayPoolId && gatewayRoutingService
      ? await gatewayRoutingService.resolveEffectiveGatewayId({ gatewayId, gatewayPoolId })
      : gatewayId;

  if (effectiveGatewayId && !gatewayConnectionService) {
    throw new RuleViolationError({
      message: `This ${providerName} connection uses a Gateway, which is not supported on this operation`
    });
  }

  return effectiveGatewayId;
};

type TGatewayHttpRequest = {
  providerName: string;
  gatewayId: string | null | undefined;
  url: URL;
  config: Omit<AxiosRequestConfig, "url" | "httpAgent" | "httpsAgent" | "maxRedirects" | "proxy">;
  // For servers on a private CA or a self-signed certificate.
  tls?: { ca?: string; rejectUnauthorized?: boolean };
};

/**
 * Sends an HTTP request straight to the service, or through its gateway when it has one. Without a gateway,
 * `safeRequest` validates the URL, blocks private IPs and pins the connection to the validated IPs, so DNS rebinding
 * cannot redirect the request after the check.
 */
export const gatewayHttpRequest = async <T>(
  { providerName, gatewayId, url, config, tls }: TGatewayHttpRequest,
  gatewayConnectionService: TGatewayRequestDeps["gatewayConnectionService"]
): Promise<T> => {
  if (gatewayId && !gatewayConnectionService) {
    throw new RuleViolationError({
      message: `This ${providerName} connection uses a Gateway, which is not supported on this operation`
    });
  }

  if (!gatewayId || !gatewayConnectionService) {
    const { data } = await safeRequest.request<T>({
      ...config,
      url: url.toString(),
      ...(tls && { ca: tls.ca, rejectUnauthorized: tls.rejectUnauthorized })
    });
    return data;
  }

  const [targetHost] = await verifyHostInputValidity({ host: url.hostname, isGateway: true, isDynamicSecret: false });
  const isHttps = url.protocol === "https:";
  const targetPort = url.port ? Number(url.port) : (isHttps && 443) || 80;

  const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
    gatewayId,
    targetHost,
    targetPort
  });

  if (!platformConnectionDetails) {
    throw new RuleViolationError({
      message: `Unable to connect to the Gateway assigned to this ${providerName} connection`
    });
  }

  return gatewayConnectionService.withProxy(
    async (proxyPort) => {
      const proxiedUrl = new URL(url.toString());
      proxiedUrl.host = `localhost:${proxyPort}`;

      const { data } = await request.request<T>({
        ...config,
        url: proxiedUrl.toString(),
        headers: { ...config.headers, Host: url.host },
        maxRedirects: 0,
        ...(isHttps && {
          httpsAgent: getSharedHttpsAgent(
            tls
              ? { servername: targetHost, ca: tls.ca, rejectUnauthorized: tls.rejectUnauthorized ?? true }
              : { servername: targetHost, rejectUnauthorized: true }
          )
        })
      });

      return data;
    },
    {
      protocol: GatewayProxyProtocol.Tcp,
      ...platformConnectionDetails
    }
  );
};

type TGatewayHttpsSend = <R>(config: AxiosRequestConfig) => Promise<AxiosResponse<R>>;

type TGatewayHttpsTarget = {
  gatewayId: string;
  hostname: string;
  port: number;
  tls: { ca?: string; rejectUnauthorized?: boolean };
};

/**
 * Opens one TCP proxy through the gateway to `hostname:port` and runs `operation` with a sender that rewrites
 * `https://hostname:port` URLs onto that proxy, so a multi-request operation pays for one tunnel.
 */
export const withGatewayHttpsProxy = async <T>(
  { gatewayId, hostname, port, tls }: TGatewayHttpsTarget,
  gatewayConnectionService: NonNullable<TGatewayRequestDeps["gatewayConnectionService"]>,
  operation: (send: TGatewayHttpsSend) => Promise<T>
): Promise<T> => {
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
        rejectUnauthorized: tls.rejectUnauthorized,
        ca: tls.ca ? [tls.ca] : undefined
      });

      const targetBaseUrl = `https://${hostname}:${port}`;
      const proxyBaseUrl = `https://localhost:${proxyPort}`;

      return operation((config) =>
        request.request({
          ...config,
          url: config.url?.replace(targetBaseUrl, proxyBaseUrl),
          headers: { ...config.headers, Host: hostname },
          httpsAgent
        })
      );
    },
    {
      protocol: GatewayProxyProtocol.Tcp,
      ...platformConnectionDetails
    }
  );
};
