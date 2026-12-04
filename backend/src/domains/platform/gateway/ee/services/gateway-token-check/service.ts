import { TGatewayTokenCheck } from "../../../ce/services/dependencies";
import { TGatewayStore, TRelayStore } from "../dependencies";

// Replica reads, as the legacy auth plugin did: a revoke can be missed until the replica catches up.
export class GatewayTokenCheckService implements TGatewayTokenCheck {
  constructor(
    private readonly gatewayStore: TGatewayStore,
    private readonly relayStore: TRelayStore
  ) {}

  async findGatewayForToken(gatewayId: string) {
    const gateway = await this.gatewayStore.findById(gatewayId);
    if (!gateway) return null;
    return { id: gateway.id, orgId: gateway.orgId, tokenVersion: gateway.tokenVersion };
  }

  async findRelayForToken(relayId: string) {
    const relay = await this.relayStore.findById(relayId);
    if (!relay) return null;
    return { id: relay.id, orgId: relay.orgId, tokenVersion: relay.tokenVersion };
  }
}
