import { TRelayProbeClient, TRelayProbeInput } from "../../services/dependencies";
import { createRelayConnection } from "../gateway-tunnel/client";

export class RelayProbeClient implements TRelayProbeClient {
  // The socket is left open, as the legacy heartbeat did.
  // eslint-disable-next-line class-methods-use-this
  async probe(input: TRelayProbeInput): Promise<void> {
    await createRelayConnection(input);
  }
}
