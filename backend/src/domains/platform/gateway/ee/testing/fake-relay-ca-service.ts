import { EntityNotFoundError } from "@app/domains/lib/errors";

import { TRelayStore } from "../services/dependencies";
import { TRelayCaService } from "../services/relay-ca/service";

type TServerRequest = Parameters<TRelayCaService["issueRelayServerCredentials"]>[0];
type TGatewayRequest = Parameters<TRelayCaService["getCredentialsForGateway"]>[0];
type TClientRequest = Parameters<TRelayCaService["getCredentialsForClient"]>[0];

// For tests of the relay services. Relays are looked up in the store the test seeds, with the real "Relay not found";
// credentials are placeholder strings naming the request, and every request is recorded.
export class FakeRelayCaService implements TRelayCaService {
  readonly serverRequests: TServerRequest[] = [];

  readonly gatewayRequests: TGatewayRequest[] = [];

  readonly clientRequests: TClientRequest[] = [];

  constructor(private readonly relayStore: TRelayStore) {}

  async issueRelayServerCredentials(input: TServerRequest) {
    this.serverRequests.push(input);
    const domain = input.orgId ?? "instance";
    return {
      pki: {
        serverCertificate: `server-cert:${domain}:${input.host}`,
        serverPrivateKey: `server-key:${input.host}`,
        clientCertificateChain: `client-chain:${domain}`
      },
      ssh: {
        serverCertificate: `ssh-host-cert:${input.host}`,
        serverPrivateKey: `ssh-host-key:${input.host}`,
        clientCAPublicKey: `ssh-client-ca:${domain}`
      }
    };
  }

  async getCredentialsForGateway(input: TGatewayRequest) {
    this.gatewayRequests.push(input);
    const relay =
      (await this.relayStore.findByName({ name: input.relayName, orgId: input.orgId })) ??
      (await this.relayStore.findByName({ name: input.relayName, orgId: null }));
    if (!relay) throw new EntityNotFoundError({ message: "Relay not found" });
    return {
      relayHost: relay.host,
      clientSshCert: `ssh-cert:${input.gatewayId}`,
      clientSshPrivateKey: `ssh-key:${input.gatewayId}`,
      serverCAPublicKey: "ssh-ca"
    };
  }

  async getCredentialsForClient(input: TClientRequest) {
    this.clientRequests.push(input);
    const relay = await this.relayStore.findById(input.relayId);
    if (!relay) throw new EntityNotFoundError({ message: "Relay not found" });
    return {
      clientCertificate: `relay-cert:${input.gatewayId}`,
      clientPrivateKey: `relay-key:${input.gatewayId}`,
      serverCertificateChain: "relay-chain",
      relayHost: relay.host
    };
  }
}
