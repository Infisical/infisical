import { z } from "zod";

import { ExternalSystemError } from "@app/domains/lib/errors";

import { AlertChannelType } from "../../../models/enums";
import {
  TAlertChannelSender,
  TChannelSendInput,
  TChannelSendResult,
  TMicrosoftTeamsWebhookClient
} from "../../dependencies";
import { buildMicrosoftTeamsPayload } from "./microsoft-teams-payload";

// Any HTTPS host: Teams incoming webhooks and Power Automate workflows live on several Microsoft domains.
export const MicrosoftTeamsChannelConfigSchema = z.object({
  webhookUrl: z
    .string()
    .max(2048)
    .url()
    .refine((url) => {
      try {
        return new URL(url).protocol === "https:";
      } catch {
        return false;
      }
    }, "Microsoft Teams webhook URL must use HTTPS")
});

// Posts an Adaptive Card through a Microsoft Teams incoming webhook or workflow URL.
export class MicrosoftTeamsChannelSender implements TAlertChannelSender {
  readonly channelType = AlertChannelType.MicrosoftTeams;

  readonly directed = false;

  readonly secretFields = ["webhookUrl"];

  readonly configSchema = MicrosoftTeamsChannelConfigSchema;

  constructor(private readonly microsoftTeamsWebhookClient: TMicrosoftTeamsWebhookClient) {}

  async send({ config, payload }: TChannelSendInput): Promise<TChannelSendResult> {
    const { webhookUrl } = MicrosoftTeamsChannelConfigSchema.parse(config);
    const result = await this.microsoftTeamsWebhookClient.post({
      webhookUrl,
      payload: buildMicrosoftTeamsPayload(payload)
    });
    // Thrown, like the Slack webhook channel: dispatch logs a thrown send and a channel test caps its message.
    if (!result.success) throw new ExternalSystemError({ message: result.error });
    return { success: true };
  }
}
