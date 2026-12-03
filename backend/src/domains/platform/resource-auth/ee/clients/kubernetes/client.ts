import { AxiosError } from "axios";

import { AuthenticationRefusedError, DomainError, RuleViolationError } from "@app/domains/lib/errors";
import {
  extractK8sUsername,
  getKubernetesServerName,
  handleAxiosError,
  KubernetesAuthErrorContext,
  TCreateTokenReviewResponse,
  withKubernetesHostScheme
} from "@app/lib/credential-checks/kubernetes";
import { logger } from "@app/lib/logger";
import { blockLocalAndPrivateIpAddresses } from "@app/lib/validator";
import { safeRequest } from "@app/lib/validator/safe-request";

import { LoginFailureReason } from "../../../ce/models/auth-method";
import { TKubernetesExecutorTarget, TKubernetesRequestExecutor } from "../../../ce/services/dependencies";
import { TKubernetesClient, TLoginErrorContext } from "../../services/dependencies";
import { isValidatorRefusal, toDomainError } from "./errors";

const TOKEN_REVIEW_TIMEOUT_MS = 10_000;
const TOKEN_REVIEW_API_VERSION = "authentication.k8s.io/v1";
const TOKEN_REVIEW_KIND = "TokenReview";
const TOKEN_REVIEW_PATH = "/apis/authentication.k8s.io/v1/tokenreviews";
const TOKEN_REVIEW_PROBE_TOKEN = "test-token-for-permission-validation";
// A TokenReview response is a few KB; the largest part is the echoed token, itself capped at 8KB by the route schema.
// Bounded so an operator-supplied host cannot make us buffer an arbitrary body.
const TOKEN_REVIEW_MAX_RESPONSE_BYTES = 64 * 1024;

export class KubernetesClient implements TKubernetesClient {
  // The host is operator-supplied and the backend POSTs to it on every login, so without this an org admin could use
  // the auth config to reach hosts inside our own network.
  // eslint-disable-next-line class-methods-use-this
  async assertHostAllowed(kubernetesHost: string): Promise<void> {
    const url = kubernetesHost.startsWith("https://") ? kubernetesHost : `https://${kubernetesHost}`;
    try {
      await blockLocalAndPrivateIpAddresses(url);
    } catch (err) {
      if (isValidatorRefusal(err)) {
        throw new RuleViolationError({
          message: `Kubernetes host '${kubernetesHost}' is not an allowed address: ${err.message}. Use an address Infisical can reach over the public internet, or use Token or AWS auth for a private cluster.`,
          cause: err
        });
      }
      throw err;
    }
  }

  // eslint-disable-next-line class-methods-use-this
  buildDirectExecutor({
    kubernetesHost,
    caCertificate,
    verifyTlsCertificate
  }: {
    kubernetesHost: string;
    caCertificate?: string;
    verifyTlsCertificate: boolean;
  }): TKubernetesExecutorTarget {
    const baseUrl = withKubernetesHostScheme(kubernetesHost);

    const executor: TKubernetesRequestExecutor = async <T>(
      method: "get" | "post",
      path: string,
      body?: object,
      headers?: Record<string, string>
    ) => {
      // Fresh per call: an abort signal must not be shared between requests.
      const config = {
        headers,
        ca: caCertificate || undefined,
        rejectUnauthorized: verifyTlsCertificate,
        servername: getKubernetesServerName(kubernetesHost),
        timeout: TOKEN_REVIEW_TIMEOUT_MS,
        signal: AbortSignal.timeout(TOKEN_REVIEW_TIMEOUT_MS),
        maxContentLength: TOKEN_REVIEW_MAX_RESPONSE_BYTES,
        validateStatus: () => true
      };

      // safeRequest pins the connection to the addresses it validated, so a hostname that re-resolves to a private
      // address between config time and login cannot be reached.
      const res =
        method === "get"
          ? await safeRequest.get<T>(`${baseUrl}${path}`, config)
          : await safeRequest.post<T>(`${baseUrl}${path}`, body, config);

      return { status: res.status, data: res.data };
    };

    return { executor, target: kubernetesHost };
  }

  // Surfaces a bad host or reviewer when the config is saved rather than when a gateway later fails to start.
  // eslint-disable-next-line class-methods-use-this
  async validateReachable({
    executor,
    target,
    tokenReviewerJwt,
    isGatewayReviewer
  }: {
    executor: TKubernetesRequestExecutor;
    target: string;
    tokenReviewerJwt?: string;
    isGatewayReviewer: boolean;
  }): Promise<void> {
    const classify = (err: unknown, context: KubernetesAuthErrorContext): DomainError => {
      // Checked before anything else: the proxy layer wraps an aborted tunnel as an error whose message is just
      // "canceled". A gateway that is not a pod in the cluster has no service account to review with, so the request
      // never completes.
      if (isGatewayReviewer) {
        return new RuleViolationError({
          message:
            "The selected gateway could not review the token with its own service account. Gateway as Reviewer requires that gateway to run as a pod inside the cluster with the system:auth-delegator ClusterRole. Use the token reviewer JWT mode for a gateway outside the cluster."
        });
      }
      if (err instanceof AxiosError) {
        return toDomainError(
          handleAxiosError(err, { kubernetesHost: target, credentials: [tokenReviewerJwt] }, context)
        );
      }
      return new RuleViolationError({
        message: `Failed to reach the Kubernetes API server at ${target}: ${(err as Error).message}`
      });
    };

    let versionStatus: number;
    try {
      const res = await executor("get", "/version");
      versionStatus = res.status;
    } catch (err) {
      throw classify(err, KubernetesAuthErrorContext.KubernetesHost);
    }
    // 401/403 are fine: /version can require authentication. A 404 means the address does not serve the Kubernetes
    // API at all, which is the common typo.
    if (versionStatus === 404) {
      throw new RuleViolationError({
        message: `${target} does not look like a Kubernetes API server: /version returned 404. Verify the host and port.`
      });
    }
    if (versionStatus >= 500) {
      throw new RuleViolationError({
        message: `Kubernetes API server at ${target} returned ${versionStatus}. Verify the host is correct and healthy.`
      });
    }

    // Nothing to probe when Infisical will fall back to letting the incoming token review itself: that token does
    // not exist until a gateway actually logs in.
    if (!tokenReviewerJwt && !isGatewayReviewer) return;

    let review: { status: number; data: unknown };
    try {
      review = await executor(
        "post",
        TOKEN_REVIEW_PATH,
        {
          apiVersion: TOKEN_REVIEW_API_VERSION,
          kind: TOKEN_REVIEW_KIND,
          spec: { token: TOKEN_REVIEW_PROBE_TOKEN }
        },
        {
          "Content-Type": "application/json",
          // The gateway reviews with its own service account, so ours would be both ignored at the far end and
          // exposed to whichever gateway was chosen. The login path omits it for the same reason.
          ...(!isGatewayReviewer && tokenReviewerJwt ? { Authorization: `Bearer ${tokenReviewerJwt}` } : {})
        }
      );
    } catch (err) {
      throw classify(err, KubernetesAuthErrorContext.KubernetesApiServer);
    }

    const reviewer = isGatewayReviewer ? "The gateway's own service account" : "The token reviewer JWT";

    if (review.status === 401) {
      throw new RuleViolationError({
        message: isGatewayReviewer
          ? `${reviewer} is not authorized against the Kubernetes API server. Verify the gateway is deployed correctly.`
          : `${reviewer} is invalid or expired. Provide a valid service account token.`
      });
    }
    if (review.status === 403) {
      throw new RuleViolationError({
        message: `${reviewer} cannot perform TokenReviews. Ensure its service account has the 'system:auth-delegator' ClusterRole binding.`
      });
    }
    if (review.status >= 400) {
      const message = (review.data as { message?: string })?.message ?? `HTTP ${review.status}`;
      throw new RuleViolationError({ message: `Kubernetes API server rejected the token review check: ${message}` });
    }
  }

  // eslint-disable-next-line class-methods-use-this
  async reviewServiceAccountToken({
    jwt,
    executor,
    target,
    tokenReviewerJwt,
    isGatewayReviewer,
    allowedAudience,
    errorContext
  }: {
    jwt: string;
    executor: TKubernetesRequestExecutor;
    target: string;
    tokenReviewerJwt: string;
    isGatewayReviewer: boolean;
    allowedAudience: string;
    errorContext: TLoginErrorContext;
  }): Promise<{ namespace: string; serviceAccountName: string; audiences: string[] }> {
    const kubernetesHost = target;

    let review: TCreateTokenReviewResponse;
    try {
      const res = await executor<TCreateTokenReviewResponse>(
        "post",
        TOKEN_REVIEW_PATH,
        {
          apiVersion: TOKEN_REVIEW_API_VERSION,
          kind: TOKEN_REVIEW_KIND,
          spec: {
            token: jwt,
            ...(allowedAudience ? { audiences: [allowedAudience] } : {})
          }
        },
        {
          "Content-Type": "application/json",
          // The gateway reviewer supplies its own credential at the far end, so sending one here would override it.
          // Otherwise, with no reviewer configured the incoming token reviews itself, which works because the Helm
          // chart grants the gateway's service account system:auth-delegator.
          ...(isGatewayReviewer ? {} : { Authorization: `Bearer ${tokenReviewerJwt || jwt}` })
        }
      );
      review = res.data;
    } catch (err) {
      const isAxiosError = err instanceof AxiosError;
      const status = isAxiosError ? err.response?.status : undefined;
      // Never log the error object itself: an AxiosError carries `config.data`, which is the TokenReview body, which
      // contains the service account token.
      logger.error(
        { kubernetesHost, status, code: isAxiosError ? err.code : undefined, reason: (err as Error).message },
        `Resource Kubernetes Auth Login: token review request failed [resourceId=${errorContext.resourceId}] [kubernetesHost=${kubernetesHost}]`
      );

      const reasonCode =
        status === 401 || status === 403
          ? LoginFailureReason.TokenReviewForbidden
          : LoginFailureReason.TokenReviewRequestFailed;
      const message = isAxiosError
        ? handleAxiosError(
            err,
            { kubernetesHost, credentials: [tokenReviewerJwt, jwt] },
            KubernetesAuthErrorContext.KubernetesApiServer
          ).message
        : `Could not reach the Kubernetes API server at ${kubernetesHost} to review the service account token.`;

      throw new AuthenticationRefusedError({ message, details: { reasonCode, ...errorContext } });
    }

    // A rejected review comes back as a Status object, where `status` is the string "Failure" rather than the
    // TokenReview result. Anything that is not an object fails the same way, and treating it as one turns a denied
    // login into a 500.
    if (!review?.status || typeof review.status !== "object") {
      const reason =
        (review as unknown as { message?: string })?.message ?? "the response did not contain a review result";
      throw new AuthenticationRefusedError({
        message: `The Kubernetes API server did not return a token review: ${reason}`,
        details: { reasonCode: LoginFailureReason.TokenReviewMalformedResponse, ...errorContext }
      });
    }

    if ("error" in review.status) {
      throw new AuthenticationRefusedError({
        message: `Kubernetes token review failed: ${review.status.error}`,
        details: { reasonCode: LoginFailureReason.TokenReviewError, ...errorContext }
      });
    }

    if (!review.status.authenticated) {
      throw new AuthenticationRefusedError({
        message: "Access denied: the Kubernetes service account token is not authenticated.",
        details: { reasonCode: LoginFailureReason.TokenNotAuthenticated, ...errorContext }
      });
    }

    const { username } = review.status.user;
    let reviewed: { namespace: string; name: string };
    try {
      reviewed = extractK8sUsername(username);
    } catch {
      throw new AuthenticationRefusedError({
        message: `Access denied: '${username}' is not a Kubernetes service account. The gateway must authenticate with a service account token.`,
        details: { reasonCode: LoginFailureReason.NotAServiceAccount, ...errorContext }
      });
    }

    return {
      namespace: reviewed.namespace,
      serviceAccountName: reviewed.name,
      audiences: review.status.audiences ?? []
    };
  }
}
