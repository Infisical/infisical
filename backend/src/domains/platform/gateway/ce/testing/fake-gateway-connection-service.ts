import type net from "node:net";

import { isAxiosError } from "axios";

// The real tunnel rethrows a callback failure as this HTTP error, and callers outside the domain match on it.
// eslint-disable-next-line no-restricted-imports
import { BadRequestError } from "@app/lib/errors";

import type { TGatewayV2ConnectionDetails } from "../models/gateway-tunnel";
import {
  TGatewayConnectionService,
  TGatewayProxyOptions,
  TGatewayProxyServer,
  TGetPamConnectionDetailsInput,
  TGetPlatformConnectionDetailsInput
} from "../services/dependencies";
import { FakeGatewayAgent } from "./fake-gateway-agent";

// For tests of code that tunnels through a gateway. Every gateway resolves to placeholder credentials naming it, except
// those in `missing` (undefined, as for a deleted gateway) and those in `refusals` (throws that error, as for a
// gateway with no usable transport). withProxy runs the callback on `proxyPort` unless `proxyFailures` holds an error
// for that gateway, which it throws instead, as a tunnel that never came up does. Like the real tunnel, it rethrows a
// callback failure as a BadRequestError carrying the response's message. Every request is recorded.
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
    try {
      return await callback(FakeGatewayConnectionService.proxyPort);
    } catch (err) {
      const responseMessage = isAxiosError(err)
        ? (err.response?.data as { message?: string } | undefined)?.message
        : undefined;
      throw new BadRequestError({ message: responseMessage || (err instanceof Error ? err.message : String(err)) });
    }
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
