import { AxiosError } from "axios";

import { safeRequest } from "@app/lib/validator";

import { ALERT_CHANNEL_HTTP_TIMEOUT_MS } from "../../models/enums";
import { TDeliveryResult, TPagerDutyClient } from "../../services/dependencies";

const PAGERDUTY_EVENTS_URL = "https://events.pagerduty.com/v2/enqueue";

export class PagerDutyClient implements TPagerDutyClient {
  // The key is already the event's routing_key, which is where the Events API v2 reads it from.
  // eslint-disable-next-line class-methods-use-this
  async sendEvent({ event }: { integrationKey: string; event: Record<string, unknown> }): Promise<TDeliveryResult> {
    try {
      await safeRequest.post(PAGERDUTY_EVENTS_URL, event, {
        headers: { "Content-Type": "application/json" },
        timeout: ALERT_CHANNEL_HTTP_TIMEOUT_MS,
        signal: AbortSignal.timeout(ALERT_CHANNEL_HTTP_TIMEOUT_MS)
      });
      return { success: true };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
        statusCode: (err as AxiosError).response?.status
      };
    }
  }
}
