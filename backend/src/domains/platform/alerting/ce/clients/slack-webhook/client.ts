import { safeRequest } from "@app/lib/validator";

import { ALERT_CHANNEL_HTTP_TIMEOUT_MS } from "../../models/enums";
import { TDeliveryResult, TSlackWebhookClient } from "../../services/dependencies";

export class SlackWebhookClient implements TSlackWebhookClient {
  // eslint-disable-next-line class-methods-use-this
  async post({
    webhookUrl,
    payload
  }: {
    webhookUrl: string;
    payload: Record<string, unknown>;
  }): Promise<TDeliveryResult> {
    try {
      await safeRequest.post(webhookUrl, payload, {
        headers: { "Content-Type": "application/json" },
        timeout: ALERT_CHANNEL_HTTP_TIMEOUT_MS,
        signal: AbortSignal.timeout(ALERT_CHANNEL_HTTP_TIMEOUT_MS)
      });
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
