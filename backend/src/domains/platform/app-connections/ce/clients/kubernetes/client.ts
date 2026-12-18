import http from "node:http";

import { AxiosError } from "axios";
import { Readable } from "stream";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayHttpProxyActions,
  GatewayProxyProtocol,
  getMissingGatewayMessage,
  TGatewayConnectionService
} from "@app/domains/platform/gateway/ce/module";
import { request } from "@app/lib/config/request";
import { GatewayTransportError } from "@app/lib/errors";
import { isBadRequestError, isNotFoundError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";
import { getSharedHttpsAgent } from "@app/lib/validator/safe-request";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { KubernetesConnectionMethod } from "../../models/providers/kubernetes/kubernetes-connection-enums";
import {
  GATEWAY_SERVICE_ACCOUNT_REQUIRES_GATEWAY_MESSAGE,
  SERVICE_ACCOUNT_TOKEN_REQUIRES_GATEWAY_MESSAGE
} from "../../models/providers/kubernetes/kubernetes-connection-schemas";
import {
  TKubernetesConnectionConfig,
  TKubernetesServiceAccountTokenCredentials
} from "../../models/providers/kubernetes/kubernetes-connection-types";
import {
  describeKubernetesValidationError,
  KUBERNETES_VALIDATION_ERROR_PREFIX,
  KubernetesResponseError,
  kubernetesRequestFailure,
  kubernetesResponseMessage
} from "./errors";

// The gateway replaces this with its own in-cluster API server, so it only has to be a valid target.
export const KUBERNETES_IN_CLUSTER_API_HOST = "kubernetes.default.svc.cluster.local";
export const KUBERNETES_DEFAULT_API_PORT = 443;

const KUBERNETES_REQUEST_TIMEOUT_MS = 15_000;
const GATEWAY_PROXY_BODY_IDLE_MS = 1_000;
const MAX_VERSION_RESPONSE_BYTES = 64 * 1024;

type TKubernetesVersionResponse = { gitVersion?: string };

export type TKubernetesGatewayDeps = {
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
};

export const kubernetesConnectionOption = () => ({
  name: "Kubernetes" as const,
  app: AppConnectionProvider.Kubernetes as const,
  methods: Object.values(KubernetesConnectionMethod) as [
    KubernetesConnectionMethod.GatewayServiceAccount,
    KubernetesConnectionMethod.ServiceAccountToken
  ]
});

export const kubernetesClusterTarget = (url: string) => {
  const parsed = new URL(url);
  const { hostname } = parsed;
  return {
    hostHeader: parsed.host,
    host: hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname,
    port: parsed.port ? Number(parsed.port) : KUBERNETES_DEFAULT_API_PORT
  };
};

// The gateway's HTTP proxy sends its own errors without a length and keeps the connection open, so a body is
// complete when it stops arriving, not only when the stream ends.
export const readBodyUntilIdle = (stream: Readable, idleMs = GATEWAY_PROXY_BODY_IDLE_MS): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let idleTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const settle = () => {
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
    };
    const finish = () => {
      if (settled) return;
      settle();
      stream.destroy();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const fail = (error: Error) => {
      if (settled) return;
      settle();
      reject(error);
    };
    stream.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (idleTimer) clearTimeout(idleTimer);
      if (size > MAX_VERSION_RESPONSE_BYTES) {
        finish();
        return;
      }
      idleTimer = setTimeout(finish, idleMs);
    });
    stream.on("end", finish);
    stream.on("error", fail);
    // A stream destroyed without an error, as the request's timeout can leave it, emits only close.
    stream.on("close", () =>
      fail(new AxiosError("The response closed before it was complete", AxiosError.ECONNABORTED))
    );
  });

/** Always goes through the connection's gateway. */
export class KubernetesClient {
  constructor(
    private readonly connection: TKubernetesConnectionConfig,
    private readonly deps: TKubernetesGatewayDeps
  ) {}

  private static parseJsonObject(body: string): Record<string, unknown> | undefined {
    try {
      const parsed: unknown = JSON.parse(body);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  async validateCredentials() {
    const config = this.connection;
    try {
      if (config.method === KubernetesConnectionMethod.GatewayServiceAccount) {
        if (!config.gatewayId)
          throw new RuleViolationError({ message: GATEWAY_SERVICE_ACCOUNT_REQUIRES_GATEWAY_MESSAGE });
        await this.validateAsGatewayServiceAccount(config.gatewayId);
      } else {
        await this.validateWithToken(config.credentials);
      }
    } catch (error) {
      if (error instanceof GatewayTransportError) {
        logger.warn(
          `Failed to reach the gateway while validating a Kubernetes connection [gatewayId=${config.gatewayId ?? "none"}] [error=${error.message}]`
        );
        throw new RuleViolationError({
          message: `${KUBERNETES_VALIDATION_ERROR_PREFIX}${describeKubernetesValidationError(error, config)}`
        });
      }
      throw error;
    }

    // Nothing is stored for the gateway's service account, whatever the caller sent as credentials.
    return config.method === KubernetesConnectionMethod.GatewayServiceAccount ? {} : config.credentials;
  }

  // Runs inside the gateway proxy callback as well: the proxy rethrows whatever leaves the callback with only
  // its message, so the status and error code have to be read before then.
  private async readClusterVersion(send: () => Promise<TKubernetesVersionResponse | undefined>) {
    const config = this.connection;
    let version: TKubernetesVersionResponse | undefined;
    try {
      version = await send();
    } catch (error) {
      if (isBadRequestError(error) || isNotFoundError(error) || error instanceof RuleViolationError) {
        throw error;
      }
      const { status, code } = kubernetesRequestFailure(error);
      logger.warn(
        { status, code, message: error instanceof Error ? error.message : String(error) },
        `Failed to validate Kubernetes connection [method=${config.method}] [gatewayId=${config.gatewayId ?? "none"}]`
      );
      throw new RuleViolationError({
        message: `${KUBERNETES_VALIDATION_ERROR_PREFIX}${describeKubernetesValidationError(error, config)}`
      });
    }
    if (typeof version?.gitVersion !== "string") {
      throw new RuleViolationError({
        message: `${KUBERNETES_VALIDATION_ERROR_PREFIX}the cluster URL did not respond like a Kubernetes API server. Check the URL.`
      });
    }
  }

  private async validateAsGatewayServiceAccount(gatewayId: string) {
    const { gatewayConnectionService } = this.deps;
    const connectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: `https://${KUBERNETES_IN_CLUSTER_API_HOST}`,
      targetPort: KUBERNETES_DEFAULT_API_PORT
    });
    if (!connectionDetails) throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });

    await gatewayConnectionService.withProxy(
      (proxyPort) =>
        this.readClusterVersion(async () => {
          // The gateway proxy listens on 127.0.0.1 only, and an HTTP_PROXY set for outbound traffic must never carry
          // this request away from it.
          const response = await request.get<Readable>(`http://127.0.0.1:${proxyPort}/version`, {
            headers: { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount },
            responseType: "stream",
            proxy: false,
            httpAgent: new http.Agent(),
            validateStatus: () => true,
            timeout: KUBERNETES_REQUEST_TIMEOUT_MS,
            signal: AbortSignal.timeout(KUBERNETES_REQUEST_TIMEOUT_MS)
          });
          const body = KubernetesClient.parseJsonObject(await readBodyUntilIdle(response.data));
          if (response.status < 200 || response.status >= 300) {
            throw new KubernetesResponseError(response.status, kubernetesResponseMessage(body));
          }
          return body as TKubernetesVersionResponse | undefined;
        }),
      { protocol: GatewayProxyProtocol.Http, ...connectionDetails }
    );
  }

  private async validateWithToken(credentials: TKubernetesServiceAccountTokenCredentials) {
    const { gatewayConnectionService } = this.deps;
    const target = kubernetesClusterTarget(credentials.url);
    const headers = { Authorization: `Bearer ${credentials.token}`, Accept: "application/json" };
    const rejectUnauthorized = credentials.sslRejectUnauthorized ?? true;
    const ca = credentials.sslCertificate ? { ca: credentials.sslCertificate } : {};

    const { gatewayId } = this.connection;
    if (!gatewayId) throw new RuleViolationError({ message: SERVICE_ACCOUNT_TOKEN_REQUIRES_GATEWAY_MESSAGE });

    const [targetHost] = await verifyHostInputValidity({
      host: target.host,
      isGateway: true,
      isDynamicSecret: false
    });
    const connectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost,
      targetPort: target.port
    });
    if (!connectionDetails) throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });

    await gatewayConnectionService.withProxy(
      (proxyPort) =>
        this.readClusterVersion(async () => {
          const { data } = await request.get<TKubernetesVersionResponse>(`https://127.0.0.1:${proxyPort}/version`, {
            headers: { ...headers, Host: target.hostHeader },
            proxy: false,
            timeout: KUBERNETES_REQUEST_TIMEOUT_MS,
            signal: AbortSignal.timeout(KUBERNETES_REQUEST_TIMEOUT_MS),
            maxRedirects: 0,
            maxContentLength: MAX_VERSION_RESPONSE_BYTES,
            httpsAgent: getSharedHttpsAgent({ servername: targetHost, rejectUnauthorized, ...ca })
          });
          return data;
        }),
      { protocol: GatewayProxyProtocol.Tcp, ...connectionDetails }
    );
  }
}
