import { AxiosError } from "axios";

import { safeRequest } from "@app/lib/validator";

import { ALERT_CHANNEL_HTTP_TIMEOUT_MS } from "../../models/enums";
import { TDeliveryResult, TIncidentIoClient } from "../../services/dependencies";

export class IncidentIoClient implements TIncidentIoClient {
  // eslint-disable-next-line class-methods-use-this
  async sendEvent({
    url,
    token,
    event
  }: {
    url: string;
    token: string;
    event: Record<string, unknown>;
  }): Promise<TDeliveryResult> {
    try {
      await safeRequest.post(url, event, {
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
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
