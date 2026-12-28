import { TDeliveryResult, TWebhookClient } from "../services/dependencies";

// Records every request. Set `result` to make the next requests fail the way the real client reports a failure.
export class FakeWebhookClient implements TWebhookClient {
  readonly requests: { url: string; headers: Record<string, string>; body: string }[] = [];

  result: TDeliveryResult = { success: true };

  post = async (input: { url: string; headers: Record<string, string>; body: string }): Promise<TDeliveryResult> => {
    this.requests.push(input);
    return this.result;
  };
}
