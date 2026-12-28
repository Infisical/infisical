import { TDeliveryResult, TSlackWebhookClient } from "../services/dependencies";

// Records every post. Set `result` to make the next posts fail the way the real client reports a failure.
export class FakeSlackWebhookClient implements TSlackWebhookClient {
  readonly posts: { webhookUrl: string; payload: Record<string, unknown> }[] = [];

  result: TDeliveryResult = { success: true };

  post = async (input: { webhookUrl: string; payload: Record<string, unknown> }): Promise<TDeliveryResult> => {
    this.posts.push(input);
    return this.result;
  };
}
