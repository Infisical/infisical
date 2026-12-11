import { HttpStatusCode } from "axios";

import { GatewayRpcResponseTooLargeError, postGatewayRpc } from "./gateway-rpc";

export enum KubernetesScanAuthMethod {
  Gateway = "gateway",
  Token = "token"
}

export enum KubernetesScanFailureKind {
  Auth = "auth",
  Transport = "transport",
  NotInCluster = "notInCluster",
  ServiceAccount = "serviceAccount",
  ClusterIdentity = "clusterIdentity",
  Unknown = "unknown"
}

export type TKubernetesCertificateScanRequest = {
  authMethod: KubernetesScanAuthMethod;
  token?: string;
  caCertificate?: string;
  insecure?: boolean;
  namespaces: string[];
  maxSecrets: number;
};

export type TKubernetesCertificateScanRpcFailure = {
  ok: false;
  status: number;
  kind: string | null;
  detail: string;
};

const KUBERNETES_SCAN_GATEWAY_BUDGET_MS = 5 * 60 * 1000;
// Longer than the gateway's own budget, so a slow scan comes back as its partial result instead of a client timeout.
const KUBERNETES_SCAN_RPC_TIMEOUT_MS = KUBERNETES_SCAN_GATEWAY_BUDGET_MS + 60 * 1000;
const MAX_KUBERNETES_SCAN_RESPONSE_BYTES = 24 * 1024 * 1024;

export const callKubernetesCertificateScan = async (args: {
  port: number;
  request: TKubernetesCertificateScanRequest;
}): Promise<{ ok: true; result: unknown } | TKubernetesCertificateScanRpcFailure> => {
  let raw: Awaited<ReturnType<typeof postGatewayRpc>>;
  try {
    raw = await postGatewayRpc({
      port: args.port,
      path: "/v1/scan-kubernetes-certificates",
      payload: JSON.stringify({ ...args.request, timeoutMs: KUBERNETES_SCAN_GATEWAY_BUDGET_MS }),
      timeoutMs: KUBERNETES_SCAN_RPC_TIMEOUT_MS,
      deadlineMs: KUBERNETES_SCAN_RPC_TIMEOUT_MS,
      maxResponseBytes: MAX_KUBERNETES_SCAN_RESPONSE_BYTES,
      label: "Kubernetes certificate scan"
    });
  } catch (error) {
    if (error instanceof GatewayRpcResponseTooLargeError) {
      return { ok: false, status: HttpStatusCode.PayloadTooLarge, kind: null, detail: error.message };
    }
    throw error;
  }

  const body = (() => {
    try {
      return JSON.parse(raw.text) as { result?: unknown; error?: { message?: string; kind?: string } };
    } catch {
      return undefined;
    }
  })();

  if (raw.status >= 200 && raw.status < 300) {
    if (!body) {
      return { ok: false, status: HttpStatusCode.BadGateway, kind: null, detail: "Malformed response body" };
    }
    return { ok: true, result: body.result };
  }

  return {
    ok: false,
    status: raw.status,
    kind: body?.error?.kind ?? null,
    detail: body?.error?.message ?? `HTTP ${raw.status}`
  };
};
