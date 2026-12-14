import http from "node:http";

import { HttpStatusCode } from "axios";

import { logger } from "@app/lib/logger";

import {
  AdcsRpcEndpoint,
  AdcsRpcRequestBody,
  AdcsRpcResponse,
  GatewayFailureKind,
  Pkcs11ErrorCode,
  Pkcs11RpcEndpoint,
  Pkcs11RpcRequestBody,
  Pkcs11RpcResponse,
  SshExecCredentials,
  SshExecResponse,
  SshExecResult,
  TCertificateScanRequest,
  TKubernetesCertificateScanRequest,
  TKubernetesCertificateScanRpcFailure,
  TCertificateScanRpcFailure,
  TestConnectionResponse,
  TGatewayAgent,
  TSqlRpcResponse,
  WinRmRpcEndpoint,
  WinRmRpcRequestBody,
  WinRmRpcResponse
} from "../../../ce/services/dependencies";
import { GatewayRpcResponseTooLargeError } from "./errors";

type GatewayRpcRawResponse = { status: number; text: string };

const MAX_LARGE_RPC_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_SMALL_RPC_RESPONSE_BYTES = 1024 * 1024;
const MAX_WINRM_RPC_RESPONSE_BYTES = 1024 * 1024;
const TEST_CONNECTION_RPC_TIMEOUT_MS = 60_000;
const SSH_EXEC_RPC_TIMEOUT_MS = 120_000;
// Must exceed the gateway's own connection deadline (op 120s + 15s flush margin) so a gateway-side timeout
// surfaces as its structured error rather than an opaque client timeout.
const WINRM_RPC_TIMEOUT_MS = 150_000;
// Enrollment can take longer than a simple property read (CA policy modules,
// pending approval checks), so allow a generous ceiling.
const ADCS_RPC_TIMEOUT_MS = 90_000;
const PKCS11_RPC_TIMEOUT_MS = 30_000;
const SQL_RPC_TIMEOUT_MS = 60_000;
const CERTIFICATE_SCAN_RPC_TIMEOUT_MS = 12 * 60 * 1000;
const MAX_CERTIFICATE_SCAN_RESPONSE_BYTES = 16 * 1024 * 1024;
const KUBERNETES_SCAN_GATEWAY_BUDGET_MS = 5 * 60 * 1000;
// Longer than the gateway's own budget, so a slow scan comes back as its partial result instead of a client timeout.
const KUBERNETES_SCAN_RPC_TIMEOUT_MS = KUBERNETES_SCAN_GATEWAY_BUDGET_MS + 60 * 1000;
const MAX_KUBERNETES_SCAN_RESPONSE_BYTES = 24 * 1024 * 1024;

// The shared transport for calls to the gateway agent's own HTTP endpoints, sent over the local tunnel port.
export class GatewayAgentClient implements TGatewayAgent {
  // The gateway performs the ssh login (any auth method, including certificates the node client cannot present) and
  // returns the command output.
  async sshExec(args: {
    port: number;
    command: string;
    credentials: SshExecCredentials;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<SshExecResponse> {
    const { status, text } = await this.post({
      port: args.port,
      path: "/v1/exec",
      payload: JSON.stringify({
        command: args.command,
        ...args.credentials,
        timeoutMs: args.timeoutMs
      }),
      timeoutMs: SSH_EXEC_RPC_TIMEOUT_MS,
      maxResponseBytes: MAX_LARGE_RPC_RESPONSE_BYTES,
      signal: args.signal,
      label: "SSH exec"
    });

    if (!text)
      return {
        ok: false,
        status,
        errorMessage: `Empty response from gateway (status ${status})`
      };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        status,
        errorMessage: `Malformed response from gateway: ${text.slice(0, 256)}`
      };
    }
    if (status >= 200 && status < 300) {
      const { result } = parsed as { result?: SshExecResult };
      if (!result)
        return {
          ok: false,
          status,
          errorMessage: "Gateway response missing `result` field"
        };
      return { ok: true, status, result };
    }
    const errEnv = (parsed as { error?: { message?: string } }).error;
    return {
      ok: false,
      status,
      errorMessage: errEnv?.message ?? `Gateway returned HTTP ${status}`
    };
  }

  // The gateway TCP-probes every target in-network and returns the reachable "host:port" set, so a scan can filter a
  // whole CIDR to live hosts.
  async portSweep(args: {
    port: number;
    targets: string[];
    dialTimeoutMs: number;
    responseTimeoutMs: number;
    signal?: AbortSignal;
  }): Promise<Set<string>> {
    const { status, text } = await this.post({
      port: args.port,
      path: "/v1/sweep",
      payload: JSON.stringify({
        targets: args.targets,
        timeoutMs: args.dialTimeoutMs
      }),
      timeoutMs: args.responseTimeoutMs,
      maxResponseBytes: MAX_LARGE_RPC_RESPONSE_BYTES,
      signal: args.signal,
      label: "Port sweep"
    });

    if (status < 200 || status >= 300) {
      const errEnv = (() => {
        try {
          return (JSON.parse(text) as { error?: { message?: string } }).error;
        } catch {
          return undefined;
        }
      })();
      throw new Error(errEnv?.message ?? `Port sweep returned HTTP ${status}`);
    }
    try {
      const parsed = JSON.parse(text) as { open?: string[] };
      return new Set(parsed.open ?? []);
    } catch {
      throw new Error("Invalid port sweep response");
    }
  }

  async winRm<T>(args: {
    port: number;
    endpoint: WinRmRpcEndpoint;
    body: WinRmRpcRequestBody;
    maxResponseBytes?: number;
  }): Promise<WinRmRpcResponse<T>> {
    let raw: GatewayRpcRawResponse;
    try {
      raw = await this.post({
        port: args.port,
        path: args.endpoint,
        payload: JSON.stringify(args.body),
        timeoutMs: WINRM_RPC_TIMEOUT_MS,
        deadlineMs: WINRM_RPC_TIMEOUT_MS,
        maxResponseBytes: args.maxResponseBytes ?? MAX_WINRM_RPC_RESPONSE_BYTES,
        label: "WinRM"
      });
    } catch (error) {
      if (error instanceof GatewayRpcResponseTooLargeError) {
        return {
          ok: false,
          status: HttpStatusCode.PayloadTooLarge,
          errorMessage: error.message,
          kind: null
        };
      }
      throw error;
    }
    const { status, text } = raw;

    if (!text) {
      return {
        ok: false,
        status,
        errorMessage: `Empty response body from Gateway (status ${status})`
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        status,
        errorMessage: `Malformed response body from Gateway: ${text.slice(0, 256)}`
      };
    }
    if (status >= 200 && status < 300) {
      const { result } = parsed as { result?: T };
      if (result === undefined) {
        return {
          ok: false,
          status,
          errorMessage: "Gateway response missing `result` field"
        };
      }
      return { ok: true, status, result };
    }
    const errEnv = (parsed as { error?: { message?: string; kind?: GatewayFailureKind } }).error;
    return {
      ok: false,
      status,
      errorMessage: errEnv?.message ?? `Gateway returned HTTP ${status}`,
      kind: errEnv?.kind ?? null
    };
  }

  async adcs<T>(args: {
    port: number;
    endpoint: AdcsRpcEndpoint;
    body: AdcsRpcRequestBody;
  }): Promise<AdcsRpcResponse<T>> {
    const { status, text } = await this.post({
      port: args.port,
      path: args.endpoint,
      payload: JSON.stringify(args.body),
      timeoutMs: ADCS_RPC_TIMEOUT_MS,
      label: "ADCS"
    });

    if (!text) {
      return {
        ok: false,
        status,
        errorMessage: `Empty response body from Gateway (status ${status})`
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        status,
        errorMessage: `Malformed response body from Gateway: ${text.slice(0, 256)}`
      };
    }
    if (status >= 200 && status < 300) {
      const { result } = parsed as { result?: T };
      if (result === undefined) {
        return {
          ok: false,
          status,
          errorMessage: "Gateway response missing `result` field"
        };
      }
      return { ok: true, status, result };
    }
    const errEnv = (
      parsed as {
        error?: { message?: unknown; code?: unknown; details?: unknown };
      }
    ).error;
    const errorDetails = errEnv?.details;
    return {
      ok: false,
      status,
      errorMessage: typeof errEnv?.message === "string" ? errEnv.message : `Gateway returned HTTP ${status}`,
      errorCode: typeof errEnv?.code === "string" ? errEnv.code : undefined,
      errorDetails:
        errorDetails && typeof errorDetails === "object" && !Array.isArray(errorDetails)
          ? (errorDetails as Record<string, unknown>)
          : undefined
    };
  }

  async pkcs11<T>(args: {
    port: number;
    endpoint: Pkcs11RpcEndpoint;
    body: Pkcs11RpcRequestBody;
    timeoutMs?: number;
  }): Promise<Pkcs11RpcResponse<T>> {
    const { status, text } = await this.post({
      port: args.port,
      path: args.endpoint,
      payload: JSON.stringify(args.body),
      timeoutMs: args.timeoutMs ?? PKCS11_RPC_TIMEOUT_MS,
      label: "PKCS#11"
    });

    if (status === 404) {
      return {
        ok: false,
        status,
        errorCode: Pkcs11ErrorCode.UnsupportedGatewayVersion,
        errorMessage: "This gateway version does not support this operation. Update the gateway to the latest version."
      };
    }
    if (!text) {
      return {
        ok: false,
        status,
        errorCode: Pkcs11ErrorCode.Internal,
        errorMessage: `Empty response body from Gateway (status ${status})`
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        status,
        errorCode: Pkcs11ErrorCode.Internal,
        errorMessage: `Malformed response body from Gateway: ${text.slice(0, 256)}`
      };
    }
    if (status >= 200 && status < 300) {
      const { result } = parsed as { result?: T };
      if (result === undefined) {
        return {
          ok: false,
          status,
          errorCode: Pkcs11ErrorCode.Internal,
          errorMessage: "Gateway response missing `result` field"
        };
      }
      return { ok: true, status, result };
    }
    const errEnv = (parsed as { error?: { code?: string; message?: string } }).error;
    return {
      ok: false,
      status,
      errorCode: errEnv?.code ?? "internal",
      errorMessage: errEnv?.message ?? `Gateway returned HTTP ${status}`
    };
  }

  async sqlRotateCredential(args: {
    port: number;
    body: Record<string, unknown>;
    timeoutMs: number;
  }): Promise<TSqlRpcResponse> {
    const { status, text } = await this.post({
      port: args.port,
      path: "/v1/rotate-credential",
      payload: JSON.stringify({ ...args.body, timeoutMs: args.timeoutMs }),
      timeoutMs: SQL_RPC_TIMEOUT_MS,
      maxResponseBytes: MAX_SMALL_RPC_RESPONSE_BYTES,
      label: "SQL rotation"
    });

    if (status >= 200 && status < 300) return { ok: true };

    const errEnv = (() => {
      try {
        return (
          JSON.parse(text) as {
            error?: { message?: string; kind?: GatewayFailureKind };
          }
        ).error;
      } catch {
        return undefined;
      }
    })();
    return {
      ok: false,
      errorMessage: errEnv?.message ?? `Gateway returned HTTP ${status}`,
      kind: errEnv?.kind ?? null
    };
  }

  async certificateScan(args: {
    port: number;
    credentials: SshExecCredentials;
    request: TCertificateScanRequest;
  }): Promise<{ ok: true; result: unknown } | TCertificateScanRpcFailure> {
    const { status, text } = await this.post({
      port: args.port,
      path: "/v1/scan-certificates",
      payload: JSON.stringify({ ...args.credentials, ...args.request }),
      timeoutMs: CERTIFICATE_SCAN_RPC_TIMEOUT_MS,
      maxResponseBytes: MAX_CERTIFICATE_SCAN_RESPONSE_BYTES,
      label: "Certificate scan"
    });

    if (status >= 200 && status < 300)
      return {
        ok: true,
        result: (JSON.parse(text) as { result?: unknown }).result
      };

    const error = (() => {
      try {
        return (
          JSON.parse(text) as {
            error?: { message?: string; kind?: GatewayFailureKind };
          }
        ).error;
      } catch {
        return undefined;
      }
    })();
    return {
      ok: false,
      status,
      kind: error?.kind ?? null,
      detail: error?.message ?? `HTTP ${status}`
    };
  }

  async kubernetesCertificateScan(args: {
    port: number;
    request: TKubernetesCertificateScanRequest;
  }): Promise<{ ok: true; result: unknown } | TKubernetesCertificateScanRpcFailure> {
    let raw: { status: number; text: string };
    try {
      raw = await this.post({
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
  }

  async testConnection(args: {
    port: number;
    body: Record<string, unknown>;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<TestConnectionResponse> {
    const { status, text } = await this.post({
      port: args.port,
      path: "/v1/test-connection",
      payload: JSON.stringify({ ...args.body, timeoutMs: args.timeoutMs }),
      timeoutMs: TEST_CONNECTION_RPC_TIMEOUT_MS,
      maxResponseBytes: MAX_SMALL_RPC_RESPONSE_BYTES,
      signal: args.signal,
      label: "Test connection"
    });

    if (status >= 200 && status < 300) return { ok: true, status };

    const errEnv = (() => {
      try {
        return (
          JSON.parse(text) as {
            error?: { message?: string; kind?: GatewayFailureKind };
          }
        ).error;
      } catch {
        return undefined;
      }
    })();
    return {
      ok: false,
      status,
      errorMessage: errEnv?.message ?? `Gateway returned HTTP ${status}`,
      kind: errEnv?.kind ?? null
    };
  }

  // eslint-disable-next-line class-methods-use-this
  private post(args: {
    port: number;
    path: string;
    payload: string;
    timeoutMs: number;
    deadlineMs?: number;
    maxResponseBytes?: number;
    signal?: AbortSignal;
    label: string;
  }): Promise<GatewayRpcRawResponse> {
    const { port, path, payload, timeoutMs, deadlineMs, maxResponseBytes, signal, label } = args;
    return new Promise<GatewayRpcRawResponse>((resolve, reject) => {
      let settled = false;
      let deadlineTimer: NodeJS.Timeout | undefined;
      const finish = (run: () => void) => {
        if (settled) return;
        settled = true;
        if (deadlineTimer) clearTimeout(deadlineTimer);
        run();
      };

      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload).toString(),
            Connection: "close"
          },
          timeout: timeoutMs,
          signal
        },
        (res) => {
          const chunks: Buffer[] = [];
          let received = 0;
          res.on("data", (chunk: Buffer) => {
            received += chunk.length;
            if (maxResponseBytes !== undefined && received > maxResponseBytes) {
              req.destroy();
              finish(() =>
                reject(new GatewayRpcResponseTooLargeError(`${label} RPC response exceeded ${maxResponseBytes} bytes`))
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () =>
            finish(() =>
              resolve({
                status: res.statusCode ?? 0,
                text: Buffer.concat(chunks).toString("utf8")
              })
            )
          );
          res.on("error", (err) => {
            logger.warn({ err }, `${label} RPC response stream error [port=${port}]`);
            finish(() => reject(err));
          });
        }
      );

      if (deadlineMs !== undefined) {
        deadlineTimer = setTimeout(() => {
          req.destroy(new Error(`${label} RPC exceeded the ${deadlineMs}ms deadline`));
        }, deadlineMs);
      }
      req.on("timeout", () => {
        req.destroy(new Error(`${label} RPC timed out after ${timeoutMs}ms`));
      });
      req.on("error", (err) => {
        logger.warn({ err }, `${label} RPC request error [port=${port}]`);
        finish(() => reject(err));
      });
      req.write(payload);
      req.end();
    });
  }
}
