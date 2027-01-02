import { AxiosError, AxiosRequestConfig } from "axios";
import https from "https";

import { RuleViolationError } from "@app/domains/lib/errors";
import { GatewayHttpProxyActions } from "@app/domains/platform/gateway/ce/module";
import { request } from "@app/lib/config/request";
import {
  getJwtFingerprintForLog,
  getKubernetesHostname,
  getKubernetesServerName,
  getKubernetesStatusForLog,
  handleAxiosError,
  KubernetesAuthErrorContext,
  TCreateTokenReviewResponse,
  withKubernetesHostScheme
} from "@app/lib/credential-checks/kubernetes";
import { logger } from "@app/lib/logger";
import { getSharedHttpsAgent, safeRequest } from "@app/lib/validator/safe-request";

import { TKubernetesClient, TKubernetesProbeExecutor, TKubernetesProbeResponse } from "../../services/dependencies";
import { isKnownKubernetesError, isProbePassThrough, toDomainError } from "./errors";

const TOKEN_REVIEW_PATH = "/apis/authentication.k8s.io/v1/tokenreviews";
const TOKEN_REVIEW_TIMEOUT_MS = 10_000;
// A TokenReview response is a few KB; the largest part is the echoed token, itself capped at 8KB by the route schema.
// Bounded so an operator-supplied host cannot make us buffer an arbitrary body.
const TOKEN_REVIEW_MAX_RESPONSE_BYTES = 64 * 1024;
const VALIDATION_TIMEOUT_MS = 10_000;
// The /version and TokenReview responses are a few KB. Bounded so an operator-supplied host cannot make us buffer an
// arbitrary body.
const VALIDATION_MAX_RESPONSE_BYTES = 64 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 10_000;

const tokenReviewBody = (serviceAccountJwt: string, allowedAudience: string) => ({
  apiVersion: "authentication.k8s.io/v1",
  kind: "TokenReview",
  spec: {
    token: serviceAccountJwt,
    ...(allowedAudience ? { audiences: [allowedAudience] } : {})
  }
});

// The TokenReview calls a Kubernetes Auth login makes and the probes an attach or update runs, straight to the API
// server or over a local port a gateway tunnel opened.
export class KubernetesClient implements TKubernetesClient {
  // eslint-disable-next-line class-methods-use-this
  tunnelHttpsAgent({
    caCert,
    verifyTlsCertificate,
    servername
  }: {
    caCert?: string;
    verifyTlsCertificate?: boolean;
    servername?: string;
  }): https.Agent {
    return getSharedHttpsAgent({
      ca: caCert || undefined,
      rejectUnauthorized: verifyTlsCertificate ?? true,
      servername
    });
  }

  // eslint-disable-next-line class-methods-use-this
  async reviewWithReviewerJwt({
    identityId,
    host,
    port,
    kubernetesHost,
    tokenReviewerJwt,
    serviceAccountJwt,
    allowedAudience,
    caCert,
    verifyTlsCertificate,
    isThroughGateway
  }: Parameters<TKubernetesClient["reviewWithReviewerJwt"]>[0]): Promise<TCreateTokenReviewResponse> {
    const baseUrl = port ? `${host}:${port}` : withKubernetesHostScheme(host);
    const url = `${baseUrl}${TOKEN_REVIEW_PATH}`;
    const body = tokenReviewBody(serviceAccountJwt, allowedAudience);
    const config = {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenReviewerJwt}`
      },
      signal: AbortSignal.timeout(TOKEN_REVIEW_TIMEOUT_MS),
      timeout: TOKEN_REVIEW_TIMEOUT_MS,
      maxContentLength: TOKEN_REVIEW_MAX_RESPONSE_BYTES
    };

    // The gateway tunnels to a local proxy port, so the hop safeRequest would validate is localhost rather than the
    // Kubernetes host, and the host it does reach sits in the gateway's network rather than ours.
    const res = await (
      isThroughGateway
        ? request.post<TCreateTokenReviewResponse>(url, body, {
            ...config,
            httpsAgent: getSharedHttpsAgent({
              ca: caCert || undefined,
              rejectUnauthorized: verifyTlsCertificate,
              servername: getKubernetesHostname(kubernetesHost)
            })
          })
        : safeRequest.post<TCreateTokenReviewResponse>(url, body, {
            ...config,
            ca: caCert || undefined,
            rejectUnauthorized: verifyTlsCertificate,
            servername: getKubernetesServerName(kubernetesHost)
          })
    ).catch((err) => {
      const tokenReviewerJwtFingerprint = getJwtFingerprintForLog(tokenReviewerJwt);
      const serviceAccountJwtFingerprint = getJwtFingerprintForLog(serviceAccountJwt);

      if (err instanceof AxiosError) {
        const status = err.response?.status;
        const level = status === 401 || status === 403 ? "warn" : "error";
        logger[level](
          {
            host,
            port,
            status: err.response?.status,
            code: err.code,
            ...getKubernetesStatusForLog(err.response?.data, [tokenReviewerJwt, serviceAccountJwt]),
            tokenReviewerJwtFingerprint,
            serviceAccountJwtFingerprint
          },
          `tokenReviewCallbackRaw: Kubernetes token review request error (request error) [identityId=${identityId}] [status=${err.response?.status}] [code=${err.code}]`
        );

        throw toDomainError(
          handleAxiosError(
            err,
            { host, port, credentials: [tokenReviewerJwt, serviceAccountJwt] },
            KubernetesAuthErrorContext.KubernetesApiServer
          )
        );
      }

      const isKnown = isKnownKubernetesError(err);
      logger[isKnown ? "warn" : "error"](
        { error: err as Error, host, port, tokenReviewerJwtFingerprint, serviceAccountJwtFingerprint },
        `tokenReviewCallbackRaw: Kubernetes token review request error (non-request error) [identityId=${identityId}]`
      );

      if (isKnown) throw err;

      throw new RuleViolationError({
        name: "KubernetesTokenReviewError",
        message: (err as Error).message || "Unexpected error during token review",
        cause: err
      });
    });

    return res.data;
  }

  // eslint-disable-next-line class-methods-use-this
  async reviewWithGatewayServiceAccount({
    identityId,
    gatewayIdForLog,
    host,
    port,
    serviceAccountJwt,
    allowedAudience
  }: Parameters<TKubernetesClient["reviewWithGatewayServiceAccount"]>[0]): Promise<TCreateTokenReviewResponse> {
    logger.debug(
      { host, port },
      `tokenReviewCallbackThroughGateway: Processing kubernetes token review using gateway [identityId=${identityId}] [gatewayId=${gatewayIdForLog}] [localPort=${port}]`
    );
    const startedAt = Date.now();

    const res = await request
      .post<TCreateTokenReviewResponse>(
        `${host}:${port}${TOKEN_REVIEW_PATH}`,
        tokenReviewBody(serviceAccountJwt, allowedAudience),
        {
          headers: {
            "Content-Type": "application/json",
            "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount
          },
          signal: AbortSignal.timeout(GATEWAY_REQUEST_TIMEOUT_MS),
          timeout: GATEWAY_REQUEST_TIMEOUT_MS
        }
      )
      .catch((err) => {
        logger.error(
          { error: err as Error, host, port },
          `tokenReviewCallbackThroughGateway: Kubernetes token review request error [identityId=${identityId}] [gatewayId=${gatewayIdForLog}] [localPort=${port}] [elapsedMs=${Date.now() - startedAt}]`
        );

        if (err instanceof AxiosError) {
          throw toDomainError(
            handleAxiosError(
              err,
              { host, port, credentials: [serviceAccountJwt] },
              KubernetesAuthErrorContext.GatewayProxy
            )
          );
        }

        if (isKnownKubernetesError(err)) throw err;

        throw new RuleViolationError({
          name: "GatewayTokenReviewError",
          message: (err as Error).message || "Unexpected error during gateway token review",
          cause: err
        });
      });

    const reviewStatus = res.data?.status;
    const authenticated = Boolean(reviewStatus && "authenticated" in reviewStatus && reviewStatus.authenticated);
    // localPort is the correlation key into the gatewayTunnel:* lines, which carry the tunnel id and outlive this
    // request: the tunnel is torn down after the response is already logged.
    logger.info(
      `tokenReviewCallbackThroughGateway: Kubernetes token review completed [identityId=${identityId}] [gatewayId=${gatewayIdForLog}] [localPort=${port}] [authenticated=${authenticated}] [elapsedMs=${Date.now() - startedAt}]`
    );

    return res.data;
  }

  // eslint-disable-next-line class-methods-use-this
  async sendThroughTunnel({
    method,
    url,
    body,
    headers,
    httpsAgent
  }: Parameters<TKubernetesClient["sendThroughTunnel"]>[0]): Promise<TKubernetesProbeResponse> {
    const config: AxiosRequestConfig = {
      headers: { "Content-Type": "application/json", ...headers },
      timeout: GATEWAY_REQUEST_TIMEOUT_MS,
      signal: AbortSignal.timeout(GATEWAY_REQUEST_TIMEOUT_MS),
      validateStatus: () => true,
      ...(httpsAgent ? { httpsAgent } : {})
    };
    const res = method === "get" ? await request.get(url, config) : await request.post(url, body, config);
    return { status: res.status, statusText: res.statusText, data: res.data as unknown };
  }

  // Only network reachability: a reachable host that refuses the credentials passes.
  // eslint-disable-next-line class-methods-use-this
  async validateHostConnectivity({
    kubernetesHost,
    caCert,
    verifyTlsCertificate,
    executor
  }: {
    kubernetesHost?: string;
    caCert?: string;
    verifyTlsCertificate?: boolean;
    executor?: TKubernetesProbeExecutor;
  }): Promise<void> {
    const isGatewayMode = Boolean(executor);
    const logContext = isGatewayMode ? { context: "gateway" } : { kubernetesHost };
    const errorContext = isGatewayMode
      ? KubernetesAuthErrorContext.GatewayProxy
      : KubernetesAuthErrorContext.KubernetesHost;

    try {
      let response: TKubernetesProbeResponse;
      if (executor) {
        response = await executor("get", "/version");
      } else {
        if (!kubernetesHost) {
          throw new RuleViolationError({
            name: "KubernetesHostConnectionError",
            message: "Kubernetes host is required for API mode validation"
          });
        }
        const res = await safeRequest.get(`${withKubernetesHostScheme(kubernetesHost)}/version`, {
          ca: caCert || undefined,
          rejectUnauthorized: verifyTlsCertificate ?? true,
          servername: getKubernetesServerName(kubernetesHost),
          timeout: VALIDATION_TIMEOUT_MS,
          signal: AbortSignal.timeout(VALIDATION_TIMEOUT_MS),
          maxContentLength: VALIDATION_MAX_RESPONSE_BYTES,
          validateStatus: () => true
        });
        response = { status: res.status, statusText: res.statusText, data: res.data as unknown };
      }

      if (response.status >= 500) {
        throw new RuleViolationError({
          name: isGatewayMode ? "GatewayConnectionError" : "KubernetesHostConnectionError",
          message: `Kubernetes API returned server error: ${response.status} - ${response.statusText}`
        });
      }

      logger.info(logContext, "Kubernetes host connectivity validated successfully");
    } catch (err) {
      if (isProbePassThrough(err)) throw err;

      const error = err as Error;
      logger.error({ error, ...logContext }, "Failed to connect to Kubernetes host");

      if (err instanceof AxiosError) {
        throw toDomainError(handleAxiosError(err, { kubernetesHost }, errorContext));
      }

      throw new RuleViolationError({
        name: isGatewayMode ? "GatewayConnectionError" : "KubernetesHostConnectionError",
        message: isGatewayMode
          ? `Failed to connect to Kubernetes through gateway: ${error.message}`
          : `Failed to connect to Kubernetes host at ${kubernetesHost}: ${error.message}`,
        cause: error
      });
    }
  }

  // A TokenReview of a fake token checks the reviewer's RBAC without authenticating a real workload. Through a gateway
  // without a reviewer JWT, the gateway reviews with its own service account.
  // eslint-disable-next-line class-methods-use-this
  async validateTokenReviewerPermissions({
    kubernetesHost,
    tokenReviewerJwt,
    caCert,
    verifyTlsCertificate,
    executor
  }: {
    kubernetesHost?: string;
    tokenReviewerJwt?: string;
    caCert?: string;
    verifyTlsCertificate?: boolean;
    executor?: TKubernetesProbeExecutor;
  }): Promise<void> {
    const isGatewayMode = Boolean(executor);
    const isGatewayWithUserJwt = isGatewayMode && Boolean(tokenReviewerJwt);
    const logContext = isGatewayMode ? { context: "gateway" } : { kubernetesHost };
    const errorContext = isGatewayMode
      ? KubernetesAuthErrorContext.GatewayProxy
      : KubernetesAuthErrorContext.KubernetesApiServer;
    const errorName =
      isGatewayMode && !isGatewayWithUserJwt ? "GatewayTokenReviewPermissionError" : "TokenReviewerPermissionError";

    try {
      const probeBody = {
        apiVersion: "authentication.k8s.io/v1",
        kind: "TokenReview",
        spec: { token: "test-token-for-permission-validation" }
      };

      let response: TKubernetesProbeResponse;
      if (executor) {
        const headers = tokenReviewerJwt ? { Authorization: `Bearer ${tokenReviewerJwt}` } : undefined;
        response = await executor("post", TOKEN_REVIEW_PATH, probeBody, headers);
      } else {
        if (!kubernetesHost || !tokenReviewerJwt) {
          throw new RuleViolationError({
            name: errorName,
            message: "Kubernetes host and token reviewer JWT are required for API mode validation"
          });
        }
        const res = await safeRequest.post(
          `${withKubernetesHostScheme(kubernetesHost)}${TOKEN_REVIEW_PATH}`,
          probeBody,
          {
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${tokenReviewerJwt}`
            },
            ca: caCert || undefined,
            rejectUnauthorized: verifyTlsCertificate ?? true,
            servername: getKubernetesServerName(kubernetesHost),
            timeout: VALIDATION_TIMEOUT_MS,
            signal: AbortSignal.timeout(VALIDATION_TIMEOUT_MS),
            maxContentLength: VALIDATION_MAX_RESPONSE_BYTES,
            validateStatus: () => true
          }
        );
        response = { status: res.status, statusText: res.statusText, data: res.data as unknown };
      }

      if (response.status === 401) {
        throw new RuleViolationError({
          name: errorName,
          message:
            isGatewayMode && !isGatewayWithUserJwt
              ? "Gateway service account is not authorized. Verify the gateway is deployed correctly and has a valid service account."
              : "The token reviewer JWT is invalid or expired. Please provide a valid service account token with TokenReview permissions."
        });
      }

      if (response.status === 403) {
        const errorMessage =
          (response.data as { message?: string })?.message ||
          (isGatewayMode && !isGatewayWithUserJwt
            ? "Gateway service account does not have permission to perform TokenReviews."
            : "The token reviewer JWT does not have permission to perform TokenReviews.");
        throw new RuleViolationError({
          name: errorName,
          message: `${errorMessage}. Ensure the service account has the 'system:auth-delegator' ClusterRole binding.`
        });
      }

      if (response.status >= 200 && response.status < 300) {
        const data = response.data as { status?: { authenticated?: boolean; error?: string } };
        logger.info(
          { ...logContext, authenticated: data?.status?.authenticated },
          "Token reviewer permission validation successful"
        );
        return;
      }

      const errorMessage = (response.data as { message?: string })?.message || response.statusText;
      throw new RuleViolationError({
        name: errorName,
        message: `Unexpected response from Kubernetes API: ${response.status} - ${errorMessage}`
      });
    } catch (err) {
      if (isProbePassThrough(err)) throw err;

      const error = err as Error;
      logger.error({ error, ...logContext }, "Failed to validate token reviewer permissions");

      if (err instanceof AxiosError) {
        throw toDomainError(handleAxiosError(err, { kubernetesHost, credentials: [tokenReviewerJwt] }, errorContext));
      }

      throw new RuleViolationError({
        name: errorName,
        message: `Failed to validate token reviewer permissions: ${error.message}`
      });
    }
  }
}
