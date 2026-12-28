import { PRIVATE_ADDRESS_REFUSED_MESSAGE, safeRequest } from "@app/lib/validator";

import { ALERT_CHANNEL_HTTP_TIMEOUT_MS } from "../../models/enums";
import { TDeliveryResult, TWebhookClient } from "../../services/dependencies";

export class WebhookClient implements TWebhookClient {
  constructor(
    private readonly allowHttp: boolean,
    private readonly allowInternalIp: boolean,
    private readonly isCloud: boolean
  ) {}

  async post({
    url,
    headers,
    body
  }: {
    url: string;
    headers: Record<string, string>;
    body: string;
  }): Promise<TDeliveryResult> {
    if (!url.startsWith("https://") && !(this.allowHttp && url.startsWith("http://"))) {
      return {
        success: false,
        error: `Webhook URL must use HTTPS.${this.isCloud ? "" : " If you are self-hosting, you can allow HTTP webhook URLs by setting the 'ALERT_WEBHOOK_ALLOW_HTTP' environment variable to 'true' on your instance."}`
      };
    }

    try {
      await safeRequest.post(url, body, {
        headers,
        timeout: ALERT_CHANNEL_HTTP_TIMEOUT_MS,
        signal: AbortSignal.timeout(ALERT_CHANNEL_HTTP_TIMEOUT_MS),
        allowPrivateIps: this.allowInternalIp
      });
      return { success: true };
    } catch (err) {
      if (err instanceof Error && err.message === PRIVATE_ADDRESS_REFUSED_MESSAGE) {
        return {
          success: false,
          error: `Webhook URL points to a private or local address, which is not allowed.${this.isCloud ? "" : " If you are self-hosting, you can allow private and local addresses for webhook alerts by setting the 'ALERT_WEBHOOK_ALLOW_INTERNAL_IP' environment variable to 'true' on your instance."}`
        };
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
