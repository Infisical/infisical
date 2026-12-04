/* eslint-disable max-classes-per-file */
import type net from "node:net";

import type {
  AdcsRpcResponse,
  Pkcs11RpcResponse,
  SshExecResponse,
  TestConnectionResponse,
  TSqlRpcResponse,
  WinRmRpcResponse
} from "../models/gateway-agent";
import type { TGatewayV2ConnectionDetails } from "../models/gateway-tunnel";
import {
  TGatewayAgent,
  TGatewayConnectionService,
  TGatewayProxyOptions,
  TGatewayProxyServer,
  TGetPamConnectionDetailsInput,
  TGetPlatformConnectionDetailsInput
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

// For tests of code that tunnels through a gateway. Every gateway resolves to placeholder credentials naming it, except
// those in `missing` (undefined, as for a deleted gateway) and those in `refusals` (throws that error, as for a
// gateway with no usable transport). withProxy runs the callback on `proxyPort` unless `proxyFailures` holds an error
// for that gateway, which it throws instead, as a tunnel that never came up does. Every request is recorded.
export class FakeGatewayConnectionService implements TGatewayConnectionService {
  static readonly proxyPort = 40123;

  readonly agent = new FakeGatewayAgent();

  readonly proxyRequests: (TGatewayProxyOptions & { eager?: boolean })[] = [];

  readonly proxyFailures = new Map<string, Error>();

  readonly closedProxies: number[] = [];

  readonly missing = new Set<string>();

  readonly refusals = new Map<string, Error>();

  readonly platformRequests: TGetPlatformConnectionDetailsInput[] = [];

  readonly pamRequests: TGetPamConnectionDetailsInput[] = [];

  static detailsFor(gatewayId: string): TGatewayV2ConnectionDetails {
    return {
      gatewayId,
      relayHost: "relay.test",
      gateway: {
        clientCertificate: `gateway-cert:${gatewayId}`,
        clientPrivateKey: `gateway-key:${gatewayId}`,
        serverCertificateChain: "gateway-chain"
      },
      relay: {
        clientCertificate: `relay-cert:${gatewayId}`,
        clientPrivateKey: `relay-key:${gatewayId}`,
        serverCertificateChain: "relay-chain"
      }
    };
  }

  async getPlatformConnectionDetailsByGatewayId(
    input: TGetPlatformConnectionDetailsInput
  ): Promise<TGatewayV2ConnectionDetails | undefined> {
    this.platformRequests.push(input);
    return this.resolve(input.gatewayId);
  }

  async getPAMConnectionDetails(
    input: TGetPamConnectionDetailsInput
  ): Promise<TGatewayV2ConnectionDetails | undefined> {
    this.pamRequests.push(input);
    return this.resolve(input.gatewayId);
  }

  async withProxy<T>(callback: (port: number) => Promise<T>, options: TGatewayProxyOptions): Promise<T> {
    this.proxyRequests.push(options);
    const failure = this.proxyFailures.get(options.gatewayId);
    if (failure) throw failure;
    return callback(FakeGatewayConnectionService.proxyPort);
  }

  async openProxy(options: TGatewayProxyOptions & { eager?: boolean }): Promise<TGatewayProxyServer> {
    this.proxyRequests.push(options);
    const failure = this.proxyFailures.get(options.gatewayId);
    if (failure) throw failure;
    const { proxyPort: port } = FakeGatewayConnectionService;
    return {
      server: {} as net.Server,
      port,
      cleanup: async () => {
        this.closedProxies.push(port);
      },
      getTransportError: () => "",
      hasEstablishedChannel: () => true
    };
  }

  private resolve(gatewayId: string): TGatewayV2ConnectionDetails | undefined {
    const refusal = this.refusals.get(gatewayId);
    if (refusal) throw refusal;
    if (this.missing.has(gatewayId)) return undefined;
    return FakeGatewayConnectionService.detailsFor(gatewayId);
  }
}
