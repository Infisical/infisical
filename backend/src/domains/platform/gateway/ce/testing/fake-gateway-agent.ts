import {
  AdcsRpcResponse,
  Pkcs11RpcResponse,
  SshExecResponse,
  TestConnectionResponse,
  TGatewayAgent,
  TSqlRpcResponse,
  WinRmRpcResponse
} from "../services/dependencies";

type TAgentMethod = keyof TGatewayAgent;

// Records every agent call and answers it from `responses`, keyed by method. A response that is a function gets the
// call's arguments; an Error is thrown. A call with no response set fails the test.
export class FakeGatewayAgent implements TGatewayAgent {
  readonly calls: { method: TAgentMethod; args: Record<string, unknown> }[] = [];

  readonly responses = new Map<TAgentMethod, unknown>();

  sshExec(args: Parameters<TGatewayAgent["sshExec"]>[0]): Promise<SshExecResponse> {
    return this.respond("sshExec", args) as Promise<SshExecResponse>;
  }

  portSweep(args: Parameters<TGatewayAgent["portSweep"]>[0]): Promise<Set<string>> {
    return this.respond("portSweep", args) as Promise<Set<string>>;
  }

  winRm<T>(args: Parameters<TGatewayAgent["winRm"]>[0]): Promise<WinRmRpcResponse<T>> {
    return this.respond("winRm", args) as Promise<WinRmRpcResponse<T>>;
  }

  adcs<T>(args: Parameters<TGatewayAgent["adcs"]>[0]): Promise<AdcsRpcResponse<T>> {
    return this.respond("adcs", args) as Promise<AdcsRpcResponse<T>>;
  }

  pkcs11<T>(args: Parameters<TGatewayAgent["pkcs11"]>[0]): Promise<Pkcs11RpcResponse<T>> {
    return this.respond("pkcs11", args) as Promise<Pkcs11RpcResponse<T>>;
  }

  sqlRotateCredential(args: Parameters<TGatewayAgent["sqlRotateCredential"]>[0]): Promise<TSqlRpcResponse> {
    return this.respond("sqlRotateCredential", args) as Promise<TSqlRpcResponse>;
  }

  certificateScan(args: Parameters<TGatewayAgent["certificateScan"]>[0]): ReturnType<TGatewayAgent["certificateScan"]> {
    return this.respond("certificateScan", args) as ReturnType<TGatewayAgent["certificateScan"]>;
  }

  kubernetesCertificateScan(
    args: Parameters<TGatewayAgent["kubernetesCertificateScan"]>[0]
  ): ReturnType<TGatewayAgent["kubernetesCertificateScan"]> {
    return this.respond("kubernetesCertificateScan", args) as ReturnType<TGatewayAgent["kubernetesCertificateScan"]>;
  }

  testConnection(args: Parameters<TGatewayAgent["testConnection"]>[0]): Promise<TestConnectionResponse> {
    return this.respond("testConnection", args) as Promise<TestConnectionResponse>;
  }

  private async respond(method: TAgentMethod, args: object): Promise<unknown> {
    this.calls.push({ method, args: args as Record<string, unknown> });
    if (!this.responses.has(method)) throw new Error(`FakeGatewayAgent: no response set for ${method}`);
    const response = this.responses.get(method);
    const value = typeof response === "function" ? await (response as (a: object) => unknown)(args) : response;
    if (value instanceof Error) throw value;
    return value;
  }
}
