import { EntityNotFoundError } from "@app/domains/lib/errors";

import { TRelayCredentialIssuer } from "../services/dependencies";

type TGatewayRequest = Parameters<TRelayCredentialIssuer["getCredentialsForGateway"]>[0];
type TClientRequest = Parameters<TRelayCredentialIssuer["getCredentialsForClient"]>[0];

// For tests of the gateway services. Seed relays as `relays` (relayId -> host, and name -> relayId for the gateway
// side); an unknown relay gets the real "Relay not found". Credentials are placeholder strings naming the request.
export class FakeRelayCredentialIssuer implements TRelayCredentialIssuer {
  readonly hosts = new Map<string, string>();

  readonly idsByName = new Map<string, string>();

  readonly gatewayRequests: TGatewayRequest[] = [];

  readonly clientRequests: TClientRequest[] = [];

  addRelay({ id, name, host }: { id: string; name: string; host: string }): this {
    this.hosts.set(id, host);
    this.idsByName.set(name, id);
    return this;
  }

  async getCredentialsForGateway(input: TGatewayRequest) {
    this.gatewayRequests.push(input);
    const relayId = this.idsByName.get(input.relayName);
    const relayHost = relayId ? this.hosts.get(relayId) : undefined;
    if (!relayHost) throw new EntityNotFoundError({ message: "Relay not found" });
    return {
      relayHost,
      clientSshCert: `ssh-cert:${input.gatewayId}`,
      clientSshPrivateKey: `ssh-key:${input.gatewayId}`,
      serverCAPublicKey: "ssh-ca"
    };
  }

  async getCredentialsForClient(input: TClientRequest) {
    this.clientRequests.push(input);
    const relayHost = this.hosts.get(input.relayId);
    if (!relayHost) throw new EntityNotFoundError({ message: "Relay not found" });
    return {
      clientCertificate: `relay-cert:${input.gatewayId}`,
      clientPrivateKey: `relay-key:${input.gatewayId}`,
      serverCertificateChain: "relay-chain",
      relayHost
    };
  }
}
