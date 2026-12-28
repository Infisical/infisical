import { z } from "zod";

import { ExternalSystemError } from "@app/domains/lib/errors";

import { AlertChannelType } from "../../../models/enums";
import { TAlertChannelSender, TChannelSendInput, TChannelSendResult, TSlackWebhookClient } from "../../dependencies";
import { buildSlackPayload } from "./slack-payload";

export const SlackChannelConfigSchema = z.object({
  webhookUrl: z
    .string()
    .max(2048)
    .url()
    .refine((url) => url.startsWith("https://"), "Slack webhook URL must use HTTPS")
    .refine((url) => {
      try {
        return new URL(url).hostname === "hooks.slack.com";
      } catch {
        return false;
      }
    }, "Slack webhook URL must be from hooks.slack.com")
});

// Posts through a Slack incoming webhook URL.
export class SlackChannelSender implements TAlertChannelSender {
  readonly channelType = AlertChannelType.Slack;

  readonly directed = false;

  readonly secretFields = ["webhookUrl"];

  readonly configSchema = SlackChannelConfigSchema;

  constructor(private readonly slackWebhookClient: TSlackWebhookClient) {}

  async send({ config, payload }: TChannelSendInput): Promise<TChannelSendResult> {
    const { webhookUrl } = SlackChannelConfigSchema.parse(config);
    const result = await this.slackWebhookClient.post({ webhookUrl, payload: buildSlackPayload(payload) });
    // Thrown, as the channel always has: dispatch logs a thrown send and a channel test caps its message.
    if (!result.success) throw new ExternalSystemError({ message: result.error });
    return { success: true };
  }
}
