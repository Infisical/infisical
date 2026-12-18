import { isAxiosError } from "axios";

import { GatewayTransportError } from "@app/lib/errors";

import { KubernetesConnectionMethod } from "../../models/providers/kubernetes/kubernetes-connection-enums";
import { TKubernetesConnectionConfig } from "../../models/providers/kubernetes/kubernetes-connection-types";

export const KUBERNETES_VALIDATION_ERROR_PREFIX = "Unable to validate connection: ";
const RESPONSE_TOO_LARGE_ERROR_CODE = "ERR_BAD_RESPONSE";
// The gateway's HTTP proxy answers with these itself, before or instead of the API server's response.
const GATEWAY_PROXY_ERROR_PREFIX = "gateway: ";
const GATEWAY_WITHOUT_SERVICE_ACCOUNT_PREFIX = "gateway: failed to read k8s sa";

const TLS_VERIFICATION_ERROR_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID"
]);

type TKubernetesRequestFailure = { status?: number; code?: string; responseMessage: string };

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

export const kubernetesResponseMessage = (data: unknown) => {
  const message = (data as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" ? message : "";
};

export const kubernetesRequestFailure = (error: unknown): TKubernetesRequestFailure => {
  if (error instanceof KubernetesResponseError) {
    return { status: error.status, responseMessage: error.responseMessage };
  }
  if (isAxiosError(error)) {
    return {
      status: error.response?.status,
      code: error.code,
      responseMessage: kubernetesResponseMessage(error.response?.data)
    };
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

  const { status, code, responseMessage } = kubernetesRequestFailure(error);
  const proxyMessage = usesGatewayServiceAccount ? responseMessage : "";
  if (proxyMessage.startsWith(GATEWAY_WITHOUT_SERVICE_ACCOUNT_PREFIX)) {
    return "The gateway couldn't read a Kubernetes service account. If it runs outside the cluster, select a gateway that is deployed in the cluster, or use the Service Account Token method. If it runs in the cluster, check that automountServiceAccountToken isn't turned off for its pod or service account.";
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
