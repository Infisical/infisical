import { TDeliveryResult, TPagerDutyClient } from "../services/dependencies";

// Records every event. `failDedupKeys` fails the events with those dedup keys, as PagerDuty refusing one incident.
export class FakePagerDutyClient implements TPagerDutyClient {
  readonly events: { integrationKey: string; event: Record<string, unknown> }[] = [];

  readonly failDedupKeys = new Map<string, string>();

  sendEvent = async (input: { integrationKey: string; event: Record<string, unknown> }): Promise<TDeliveryResult> => {
    this.events.push(input);
    const error = this.failDedupKeys.get(String(input.event.dedup_key));
    return error === undefined ? { success: true } : { success: false, error };
  };
}
