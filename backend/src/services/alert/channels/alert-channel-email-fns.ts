import { logger } from "@app/lib/logger";
import { SmtpTemplates } from "@app/services/smtp/smtp-service";

import {
  EmailChannelConfigSchema,
  TAlertChannelSendContext,
  TAlertPayload,
  TChannelResult
} from "../alert-channel-types";

const MAX_ITEMS_DISPLAYED = 50;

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

const sendEmail = async (
  smtpService: TAlertChannelSendContext["deps"]["smtpService"],
  recipients: string[],
  payload: TAlertPayload
) =>
  smtpService.sendMail({
    recipients,
    subjectLine: `Infisical ${payload.resourceKind} ${payload.eventLabel} Alert`,
    substitutions: buildSubstitutions(payload),
    template: SmtpTemplates.AlertNotification
  });

export const sendEmailNotification = async (ctx: TAlertChannelSendContext): Promise<TChannelResult> => {
  EmailChannelConfigSchema.parse(ctx.config);

  const recipients = (ctx.recipients ?? []).map((recipient) => recipient.email);
  if (recipients.length === 0) {
    return { success: false, error: "No recipient for email channel" };
  }

  try {
    const { rejected } = await sendEmail(ctx.deps.smtpService, recipients, ctx.payload);
    return { success: true, ...(rejected.length ? { rejectedRecipients: rejected } : {}) };
  } catch (err) {
    const code = err instanceof Error ? (err as { code?: string }).code : undefined;
    const fallback = code ? `Delivery failed (${code})` : "Delivery failed";
    const error = err instanceof Error ? err.message || fallback : String(err);
    logger.info({ channelId: ctx.channelId, error }, `Alert email delivery failed [channelId=${ctx.channelId}]`);
    return { success: false, error };
  }
};
