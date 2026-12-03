import { createRelayConnection } from "@app/lib/gateway-v2/gateway-v2";

import { TRelayProbeClient, TRelayProbeInput } from "../../services/helpers/relay-probe-types";

export class RelayProbeClient implements TRelayProbeClient {
  // The socket is left open, as the legacy heartbeat did.
  // eslint-disable-next-line class-methods-use-this
  async probe(input: TRelayProbeInput): Promise<void> {
    await createRelayConnection(input);
  }
}
