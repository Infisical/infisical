import { TGatewayTokenCheck } from "../services/dependencies";

type TTokenSubject = { id: string; orgId: string | null; tokenVersion: number };

// Answers from what a test put in `gateways` and `relays`; unknown ids are null.
export class FakeGatewayTokenCheck implements TGatewayTokenCheck {
  readonly gateways = new Map<string, { id: string; orgId: string; tokenVersion: number }>();

  readonly relays = new Map<string, TTokenSubject>();

  findGatewayForToken = async (gatewayId: string) => {
    const gateway = this.gateways.get(gatewayId);
    return gateway ? { ...gateway } : null;
  };

  findRelayForToken = async (relayId: string) => {
    const relay = this.relays.get(relayId);
    return relay ? { ...relay } : null;
  };
}
