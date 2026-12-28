import { TDeliveryResult, TMicrosoftTeamsWebhookClient } from "../services/dependencies";

// Records every post. Set `result` to make the next posts fail the way the real client reports a failure.
export class FakeMicrosoftTeamsWebhookClient implements TMicrosoftTeamsWebhookClient {
  readonly posts: { webhookUrl: string; payload: object }[] = [];

  result: TDeliveryResult = { success: true };

  post = async (input: { webhookUrl: string; payload: object }): Promise<TDeliveryResult> => {
    this.posts.push(input);
    return this.result;
  };
}
