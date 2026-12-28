import { safeRequest } from "@app/lib/validator";

import { ALERT_CHANNEL_HTTP_TIMEOUT_MS } from "../../models/enums";
import { TDeliveryResult, TMicrosoftTeamsWebhookClient } from "../../services/dependencies";

export class MicrosoftTeamsWebhookClient implements TMicrosoftTeamsWebhookClient {
  // eslint-disable-next-line class-methods-use-this
  async post({ webhookUrl, payload }: { webhookUrl: string; payload: object }): Promise<TDeliveryResult> {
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
