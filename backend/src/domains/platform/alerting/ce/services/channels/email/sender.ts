import { z } from "zod";

import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { logger } from "@app/lib/logger";

import { AlertChannelType } from "../../../models/enums";
import { TAlertChannelSender, TAlertPayload, TChannelSendInput, TChannelSendResult } from "../../dependencies";

const MAX_ITEMS_DISPLAYED = 50;

export const EmailChannelConfigSchema = z.object({}).strip();

const buildSubstitutions = (payload: TAlertPayload) => ({
  alertName: payload.alert.name,
  eventLabel: payload.eventLabel,
  resourceKind: payload.resourceKind,
  resourceOwnerKind: payload.resourceOwnerKind,
  summary: payload.summary,
  ...(payload.alert.description ? { description: payload.alert.description } : {}),
  severity: payload.severity,
  viewUrl: payload.alert.viewUrl,
  items: payload.items.slice(0, MAX_ITEMS_DISPLAYED).map((item) => ({
    id: item.id,
    title: item.title,
    identifier: item.identifier,
    fields: item.fields ?? [],
    url: item.url
  })),
  remainingCount: Math.max(payload.items.length - MAX_ITEMS_DISPLAYED, 0)
});

// Emails one recipient per send. SMTP has no idempotency key, so a failed send is reported, never retried here.
export class EmailChannelSender implements TAlertChannelSender {
  readonly channelType = AlertChannelType.Email;

  readonly directed = true;

  readonly secretFields: string[] = [];

  readonly configSchema = EmailChannelConfigSchema;

  constructor(private readonly mailer: Pick<TDomainMailer, "sendMail">) {}

  async send({ channel, config, payload, recipient }: TChannelSendInput): Promise<TChannelSendResult> {
    EmailChannelConfigSchema.parse(config);

    if (!recipient?.email) {
      return { success: false, error: "No recipient for email channel" };
    }

    try {
      await this.mailer.sendMail({
        recipients: [recipient.email],
        subjectLine: `Infisical ${payload.resourceKind} ${payload.eventLabel} Alert`,
        substitutions: buildSubstitutions(payload),
        template: SmtpTemplates.AlertNotification
      });
      return { success: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.info({ channelId: channel.id, error }, `Alert email delivery failed [channelId=${channel.id}]`);
      return { success: false, error };
    }
  }
}
