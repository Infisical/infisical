import { request as httpRequest } from "@app/lib/config/request";
import { withGatewayV2Proxy } from "@app/lib/gateway-v2/gateway-v2";
import { GatewayHttpProxyActions, GatewayProxyProtocol, TGatewayV2ConnectionDetails } from "@app/lib/gateway-v2/types";
import { getSharedHttpsAgent } from "@app/lib/validator/safe-request";

import { TKubernetesTunnelClient } from "../../services/helpers/gateway-network-types";

const PROXY_TIMEOUT_MS = 10_000;
const PROXY_MAX_RESPONSE_BYTES = 64 * 1024;

// Where an in-cluster gateway finds its own API server. Carries a scheme to match what machine identity Kubernetes
// auth sends, and is only routing metadata: in gateway review mode the gateway resolves the address itself.
const IN_CLUSTER_API_SERVER = "https://kubernetes.default.svc.cluster.local";

const resolveTarget = (kubernetesHost?: string) => {
  if (!kubernetesHost) return { targetHost: IN_CLUSTER_API_SERVER, targetPort: 443 };

  const parsed = new URL(kubernetesHost.includes("://") ? kubernetesHost : `https://${kubernetesHost}`);
  return { targetHost: parsed.hostname, targetPort: parsed.port ? Number(parsed.port) : 443 };
};

// Routes TokenReview traffic through a gateway, for clusters whose API server Infisical cannot reach:
//   no kubernetesHost -> HTTP proxy, and the gateway reviews with its own service account (it runs in the cluster).
//   kubernetesHost    -> TCP tunnel to that address, and Infisical performs the review as usual.
export class KubernetesTunnelClient implements TKubernetesTunnelClient {
  // eslint-disable-next-line class-methods-use-this
  resolveTarget(kubernetesHost?: string) {
    return resolveTarget(kubernetesHost);
  }

  // eslint-disable-next-line class-methods-use-this
  buildExecutor({
    connectionDetails,
    kubernetesHost,
    caCertificate,
    verifyTlsCertificate
  }: {
    connectionDetails: TGatewayV2ConnectionDetails;
    kubernetesHost?: string;
    caCertificate?: string;
    verifyTlsCertificate?: boolean;
  }) {
    const isGatewayReviewer = !kubernetesHost;
    const { targetHost } = resolveTarget(kubernetesHost);

    // In gateway review mode the gateway presents its own credentials at the far end, so there is no TLS session to
    // configure here.
    const httpsAgent = isGatewayReviewer
      ? undefined
      : getSharedHttpsAgent({
          ca: caCertificate || undefined,
          rejectUnauthorized: verifyTlsCertificate ?? true,
          servername: targetHost
        });

    return async <T>(method: "get" | "post", path: string, body?: object, headers?: Record<string, string>) =>
      withGatewayV2Proxy(
        async (port) => {
          const url = `${isGatewayReviewer ? "http" : "https"}://localhost:${port}${path}`;
          const config = {
            headers: {
              ...headers,
              ...(isGatewayReviewer
                ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
                : {})
            },
            httpsAgent,
            timeout: PROXY_TIMEOUT_MS,
            signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
            maxContentLength: PROXY_MAX_RESPONSE_BYTES,
            validateStatus: () => true
          };

          const res =
            method === "get" ? await httpRequest.get<T>(url, config) : await httpRequest.post<T>(url, body, config);
          return { status: res.status, data: res.data };
        },
        {
          protocol: isGatewayReviewer ? GatewayProxyProtocol.Http : GatewayProxyProtocol.Tcp,
          ...connectionDetails,
          httpsAgent
        }
      );
  }
}
