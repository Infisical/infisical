import { z } from "zod";

import { logger } from "@app/lib/logger";
import { PAGERDUTY_INTEGRATION_KEY_ERROR, pagerDutyIntegrationKeyRegex } from "@app/lib/pagerduty/integration-key";

import { AlertChannelType } from "../../../models/enums";
import {
  TAlertChannelSender,
  TAlertItem,
  TAlertPayload,
  TChannelSendInput,
  TChannelSendResult,
  TPagerDutyClient
} from "../../dependencies";

export const PAGERDUTY_MAX_INCIDENTS_PER_RUN = 10;
const PAGERDUTY_SUMMARY_MAX_LENGTH = 1024;
// The separator PagerDuty summaries have always used (U+2014), kept so existing incidents read the same.
const SUMMARY_SEPARATOR = ` ${String.fromCodePoint(0x2014)} `;

export const PagerDutyChannelConfigSchema = z.object({
  integrationKey: z
    .string()
    .max(256)
    .refine((val) => pagerDutyIntegrationKeyRegex.test(val), PAGERDUTY_INTEGRATION_KEY_ERROR)
});

type TPagerDutyEvent = {
  routing_key: string;
  event_action: "trigger";
  dedup_key: string;
  payload: {
    summary: string;
    severity: "critical" | "error" | "warning" | "info";
    source: string;
    timestamp: string;
    component: string;
    group: string;
    class: string;
    custom_details: {
      alert_name: string;
      description?: string;
      condition?: string;
      title: string;
      identifier?: string;
      fields: Record<string, string>;
      view_url: string;
    };
  };
  links: Array<{ href: string; text: string }>;
};

// One incident per target: the dedup key is the alert and the target.
export const buildPagerDutyEvent = (
  payload: TAlertPayload,
  item: TAlertItem,
  integrationKey: string
): TPagerDutyEvent => ({
  routing_key: integrationKey,
  event_action: "trigger",
  dedup_key: `${payload.alert.id}:${item.id}`,
  payload: {
    summary: (item.summary ?? `${payload.summary}${SUMMARY_SEPARATOR}${item.title}`).slice(
      0,
      PAGERDUTY_SUMMARY_MAX_LENGTH
    ),
    severity: item.severity ?? payload.severity,
    source: `infisical-${payload.alert.resourceType}`,
    timestamp: new Date().toISOString(),
    component: payload.resourceKind,
    group: payload.alert.projectId ?? payload.alert.orgId,
    class: payload.eventKey,
    custom_details: {
      alert_name: payload.alert.name,
      ...(payload.alert.description ? { description: payload.alert.description } : {}),
      ...(payload.alert.condition ? { condition: payload.alert.condition } : {}),
      title: item.title || "N/A",
      ...(item.identifier ? { identifier: item.identifier } : {}),
      fields: Object.fromEntries((item.fields ?? []).map((field) => [field.label, field.value])),
      view_url: payload.alert.viewUrl
    }
  },
  links: [{ href: payload.alert.viewUrl, text: "View in Infisical" }]
});

// Triggers one PagerDuty incident per target, reporting each target's outcome.
export class PagerDutyChannelSender implements TAlertChannelSender {
  readonly channelType = AlertChannelType.PagerDuty;

  readonly directed = false;

  readonly secretFields = ["integrationKey"];

  readonly configSchema = PagerDutyChannelConfigSchema;

  readonly maxTargetsPerRun = PAGERDUTY_MAX_INCIDENTS_PER_RUN;

  constructor(private readonly pagerDutyClient: TPagerDutyClient) {}

  async send({ channel, config, payload }: TChannelSendInput): Promise<TChannelSendResult> {
    const { integrationKey } = PagerDutyChannelConfigSchema.parse(config);

    const targetResults = await Promise.all(
      payload.items.map(async (item) => {
        const result = await this.pagerDutyClient.sendEvent({
          integrationKey,
          event: buildPagerDutyEvent(payload, item, integrationKey)
        });
        if (result.success) return { targetId: item.id, success: true };
        logger.info(
          { channelId: channel.id, statusCode: result.statusCode, error: result.error },
          `Alert PagerDuty delivery failed [channelId=${channel.id}] [targetId=${item.id}]`
        );
        return { targetId: item.id, success: false, error: result.error };
      })
    );

    const errors = targetResults.filter((result) => !result.success && result.error).map((result) => result.error);
    if (errors.length > 0) {
      return { success: false, error: errors.join("; "), targetResults };
    }
    return { success: true, targetResults };
  }
}
