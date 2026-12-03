import { TRelayProbeClient, TRelayProbeInput } from "../services/helpers/relay-probe-types";

// Records every probe. Add a host to `unreachable` to make its probe fail with that message.
export class FakeRelayProbeClient implements TRelayProbeClient {
  readonly probes: TRelayProbeInput[] = [];

  readonly unreachable = new Map<string, string>();

  async probe(input: TRelayProbeInput): Promise<void> {
    this.probes.push(input);
    const failure = this.unreachable.get(input.relayHost);
    if (failure) throw new Error(failure);
  }
}
