import type { TGatewayV2ConnectionDetails } from "@app/lib/gateway-v2/types";

import {
  TGatewayConnectionService,
  TGetPamConnectionDetailsInput,
  TGetPlatformConnectionDetailsInput
} from "../services/dependencies";

// For tests of code that tunnels through a gateway. Every gateway resolves to placeholder credentials naming it, except
// those in `missing` (undefined, as for a deleted gateway) and those in `refusals` (throws that error, as for a
// gateway with no usable transport). Every request is recorded.
export class FakeGatewayConnectionService implements TGatewayConnectionService {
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

  private resolve(gatewayId: string): TGatewayV2ConnectionDetails | undefined {
    const refusal = this.refusals.get(gatewayId);
    if (refusal) throw refusal;
    if (this.missing.has(gatewayId)) return undefined;
    return FakeGatewayConnectionService.detailsFor(gatewayId);
  }
}
