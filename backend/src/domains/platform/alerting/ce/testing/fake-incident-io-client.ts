import { TDeliveryResult, TIncidentIoClient } from "../services/dependencies";

// Records every event. `failDedupKeys` fails the events with those deduplication keys, as incident.io refusing one.
export class FakeIncidentIoClient implements TIncidentIoClient {
  readonly events: { url: string; token: string; event: Record<string, unknown> }[] = [];

  readonly failDedupKeys = new Map<string, string>();

  sendEvent = async (input: {
    url: string;
    token: string;
    event: Record<string, unknown>;
  }): Promise<TDeliveryResult> => {
    this.events.push(input);
    const error = this.failDedupKeys.get(String(input.event.deduplication_key));
    return error === undefined ? { success: true } : { success: false, error };
  };
}
