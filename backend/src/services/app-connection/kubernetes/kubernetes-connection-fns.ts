import http from "node:http";

import { AxiosError, isAxiosError } from "axios";
import { Readable } from "stream";

import { RuleViolationError } from "@app/domains/lib/errors";
import { verifyHostInputValidity } from "@app/ee/services/dynamic-secret/dynamic-secret-fns";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { request } from "@app/lib/config/request";
import { BadRequestError, GatewayTransportError, NotFoundError } from "@app/lib/errors";
import { getMissingGatewayMessage } from "@app/lib/gateway-v2/gateway-errors";
import { withGatewayV2Proxy } from "@app/lib/gateway-v2/gateway-v2";
import { GatewayHttpProxyActions, GatewayProxyProtocol } from "@app/lib/gateway-v2/types";
import { logger } from "@app/lib/logger";
import { getSharedHttpsAgent } from "@app/lib/validator/safe-request";

import { AppConnection } from "../app-connection-enums";
import { KubernetesConnectionMethod } from "./kubernetes-connection-enums";
import {
  GATEWAY_SERVICE_ACCOUNT_REQUIRES_GATEWAY_MESSAGE,
  SERVICE_ACCOUNT_TOKEN_REQUIRES_GATEWAY_MESSAGE
} from "./kubernetes-connection-schemas";
import { TKubernetesConnectionConfig, TKubernetesServiceAccountTokenCredentials } from "./kubernetes-connection-types";

// The gateway replaces this with its own in-cluster API server, so it only has to be a valid target.
export const KUBERNETES_IN_CLUSTER_API_HOST = "kubernetes.default.svc.cluster.local";
export const KUBERNETES_DEFAULT_API_PORT = 443;

const KUBERNETES_REQUEST_TIMEOUT_MS = 15_000;
const GATEWAY_PROXY_BODY_IDLE_MS = 1_000;
const MAX_VERSION_RESPONSE_BYTES = 64 * 1024;
const RESPONSE_TOO_LARGE_ERROR_CODE = "ERR_BAD_RESPONSE";
// The gateway's HTTP proxy answers with these itself, before or instead of the API server's response.
const GATEWAY_PROXY_ERROR_PREFIX = "gateway: ";
const GATEWAY_WITHOUT_SERVICE_ACCOUNT_PREFIX = "gateway: failed to read k8s sa";
const VALIDATION_ERROR_PREFIX = "Unable to validate connection: ";

const TLS_VERIFICATION_ERROR_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID"
]);

type TKubernetesVersionResponse = { gitVersion?: string };

type TKubernetesRequestFailure = { status?: number; code?: string; responseMessage: string };

export type TKubernetesGatewayDeps = {
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">;
};

export class KubernetesResponseError extends Error {
  status: number;

  responseMessage: string;

  constructor(status: number, responseMessage: string) {
    super(`Kubernetes API responded with HTTP ${status}`);
    this.name = "KubernetesResponseError";
    this.status = status;
    this.responseMessage = responseMessage;
  }
}

export const getKubernetesConnectionListItem = () => ({
  name: "Kubernetes" as const,
  app: AppConnection.Kubernetes as const,
  methods: Object.values(KubernetesConnectionMethod) as [
    KubernetesConnectionMethod.GatewayServiceAccount,
    KubernetesConnectionMethod.ServiceAccountToken
  ]
});

// Methods that authenticate as the connection's gateway and store no credentials of their own.
export const isGatewayAuthenticatedConnectionMethod = (app: string, method: string) =>
  app === AppConnection.Kubernetes && method === KubernetesConnectionMethod.GatewayServiceAccount;

// Methods whose stored credentials are handed to the gateway itself, such as the token a scan sends to it. Moving
// such a connection to another gateway would hand that gateway the stored credentials, so the move needs them again.
export const requiresCredentialsOnGatewayChange = (app: string, method: string) =>
  app === AppConnection.Kubernetes && method === KubernetesConnectionMethod.ServiceAccountToken;

// A method that authenticates as its gateway can't work without one. Every Kubernetes connection needs one too:
// certificate discovery is the only feature that uses it, and its scans run on the gateway, so a Service Account Token
// connection without one could be saved but never used. Relax the Kubernetes part for that method once a feature can
// call the cluster from Infisical directly.
export const requiresGateway = (app: string, method: string) =>
  isGatewayAuthenticatedConnectionMethod(app, method) || app === AppConnection.Kubernetes;

export const getKubernetesClusterTarget = (url: string) => {
  const parsed = new URL(url);
  const { hostname } = parsed;
  return {
    hostHeader: parsed.host,
    host: hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname,
    port: parsed.port ? Number(parsed.port) : KUBERNETES_DEFAULT_API_PORT
  };
};

const messageOf = (data: unknown) => {
  const message = (data as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" ? message : "";
};

const toRequestFailure = (error: unknown): TKubernetesRequestFailure => {
  if (error instanceof KubernetesResponseError) {
    return { status: error.status, responseMessage: error.responseMessage };
  }
  if (isAxiosError(error)) {
    return { status: error.response?.status, code: error.code, responseMessage: messageOf(error.response?.data) };
  }
  return { responseMessage: "" };
};

export const describeKubernetesValidationError = (error: unknown, config: TKubernetesConnectionConfig): string => {
  const usesGatewayServiceAccount = config.method === KubernetesConnectionMethod.GatewayServiceAccount;

  if (error instanceof GatewayTransportError) {
    return "Could not reach the gateway through its relay. Check that the gateway and its relay are running.";
  }
  if (!(error instanceof KubernetesResponseError) && !isAxiosError(error)) {
    return "Check the connection details and try again.";
  }

  const { status, code, responseMessage } = toRequestFailure(error);
  const proxyMessage = usesGatewayServiceAccount ? responseMessage : "";
  if (proxyMessage.startsWith(GATEWAY_WITHOUT_SERVICE_ACCOUNT_PREFIX)) {
    return "The gateway is not running inside a Kubernetes cluster, so it has no service account to authenticate with. Select a gateway that is deployed in the cluster, or use the Service Account Token method.";
  }
  if (proxyMessage.startsWith(GATEWAY_PROXY_ERROR_PREFIX)) {
    return "The gateway could not reach its cluster's Kubernetes API server. Check the gateway's logs.";
  }
  if (status === 401) {
    return usesGatewayServiceAccount
      ? "The Kubernetes API server rejected the gateway's service account token. Restart the gateway so it reads a fresh token."
      : "The Kubernetes API server rejected the service account token. Check that the token is valid and has not expired.";
  }
  if (status === 403) {
    return "The Kubernetes API server refused the request. Check that the service account is allowed to read the cluster version.";
  }
  if (status && status >= 500) {
    return `The Kubernetes API server returned an error (HTTP ${status}). Try again later.`;
  }
  if (status) {
    return `The cluster URL did not respond like a Kubernetes API server (HTTP ${status}). Check the URL.`;
  }
  if (code && TLS_VERIFICATION_ERROR_CODES.has(code)) {
    return "The API server's TLS certificate could not be verified. Add the cluster's CA certificate to the connection, and check that the cluster URL uses a name or address the certificate covers.";
  }
  if (code === RESPONSE_TOO_LARGE_ERROR_CODE) {
    return "The cluster URL did not respond like a Kubernetes API server. Check the URL.";
  }
  return "The gateway could not reach the Kubernetes API server. Check the cluster URL and that the gateway can connect to it.";
};

// Runs inside the gateway proxy callback as well: the proxy rethrows whatever leaves the callback with only
// its message, so the status and error code have to be read before then.
const readClusterVersion = async (
  config: TKubernetesConnectionConfig,
  send: () => Promise<TKubernetesVersionResponse | undefined>
) => {
  let version: TKubernetesVersionResponse | undefined;
  try {
    version = await send();
  } catch (error) {
    if (error instanceof BadRequestError || error instanceof NotFoundError || error instanceof RuleViolationError) {
      throw error;
    }
    const { status, code } = toRequestFailure(error);
    logger.warn(
      { status, code, message: error instanceof Error ? error.message : String(error) },
      `Failed to validate Kubernetes connection [method=${config.method}] [gatewayId=${config.gatewayId ?? "none"}]`
    );
    throw new BadRequestError({
      message: `${VALIDATION_ERROR_PREFIX}${describeKubernetesValidationError(error, config)}`
    });
  }
  if (typeof version?.gitVersion !== "string") {
    throw new BadRequestError({
      message: `${VALIDATION_ERROR_PREFIX}the cluster URL did not respond like a Kubernetes API server. Check the URL.`
    });
  }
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

const parseJsonObject = (body: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

const validateAsGatewayServiceAccount = async (
  config: TKubernetesConnectionConfig,
  gatewayId: string,
  { gatewayV2Service }: TKubernetesGatewayDeps
) => {
  const connectionDetails = await gatewayV2Service.getPlatformConnectionDetailsByGatewayId({
    gatewayId,
    targetHost: `https://${KUBERNETES_IN_CLUSTER_API_HOST}`,
    targetPort: KUBERNETES_DEFAULT_API_PORT
  });
  if (!connectionDetails) throw new NotFoundError({ message: getMissingGatewayMessage(gatewayId) });

  await withGatewayV2Proxy(
    (proxyPort) =>
      readClusterVersion(config, async () => {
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
        const body = parseJsonObject(await readBodyUntilIdle(response.data));
        if (response.status < 200 || response.status >= 300) {
          throw new KubernetesResponseError(response.status, messageOf(body));
        }
        return body as TKubernetesVersionResponse | undefined;
      }),
    { protocol: GatewayProxyProtocol.Http, ...connectionDetails }
  );
};

const validateWithToken = async (
  config: TKubernetesConnectionConfig,
  credentials: TKubernetesServiceAccountTokenCredentials,
  { gatewayV2Service }: TKubernetesGatewayDeps
) => {
  const target = getKubernetesClusterTarget(credentials.url);
  const headers = { Authorization: `Bearer ${credentials.token}`, Accept: "application/json" };
  const rejectUnauthorized = credentials.sslRejectUnauthorized ?? true;
  const ca = credentials.sslCertificate ? { ca: credentials.sslCertificate } : {};

  const { gatewayId } = config;
  if (!gatewayId) throw new BadRequestError({ message: SERVICE_ACCOUNT_TOKEN_REQUIRES_GATEWAY_MESSAGE });

  const [targetHost] = await verifyHostInputValidity({ host: target.host, isGateway: true, isDynamicSecret: false });
  const connectionDetails = await gatewayV2Service.getPlatformConnectionDetailsByGatewayId({
    gatewayId,
    targetHost,
    targetPort: target.port
  });
  if (!connectionDetails) throw new NotFoundError({ message: getMissingGatewayMessage(gatewayId) });

  await withGatewayV2Proxy(
    (proxyPort) =>
      readClusterVersion(config, async () => {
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
};

export const validateKubernetesConnectionCredentials = async (
  config: TKubernetesConnectionConfig,
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">
) => {
  try {
    if (config.method === KubernetesConnectionMethod.GatewayServiceAccount) {
      if (!config.gatewayId) throw new BadRequestError({ message: GATEWAY_SERVICE_ACCOUNT_REQUIRES_GATEWAY_MESSAGE });
      await validateAsGatewayServiceAccount(config, config.gatewayId, { gatewayV2Service });
    } else {
      await validateWithToken(config, config.credentials, { gatewayV2Service });
    }
  } catch (error) {
    if (error instanceof GatewayTransportError) {
      logger.warn(
        `Failed to reach the gateway while validating a Kubernetes connection [gatewayId=${config.gatewayId ?? "none"}] [error=${error.message}]`
      );
      throw new BadRequestError({
        message: `${VALIDATION_ERROR_PREFIX}${describeKubernetesValidationError(error, config)}`
      });
    }
    throw error;
  }

  // Nothing is stored for the gateway's service account, whatever the caller sent as credentials.
  return config.method === KubernetesConnectionMethod.GatewayServiceAccount ? {} : config.credentials;
};
