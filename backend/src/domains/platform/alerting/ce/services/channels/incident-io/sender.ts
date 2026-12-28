import RE2 from "re2";
import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AlertChannelType } from "../../../models/enums";
import {
  TAlertChannelSender,
  TAlertItem,
  TAlertPayload,
  TChannelSendInput,
  TChannelSendResult,
  TIncidentIoClient
} from "../../dependencies";
import { httpHeaderValueRegex, UNSENDABLE_CHARACTER_MESSAGE } from "../webhook/webhook-config";

export const INCIDENT_IO_MAX_ALERTS_PER_RUN = 10;
const INCIDENT_IO_TITLE_MAX_LENGTH = 1024;
const INCIDENT_IO_DESCRIPTION_MAX_LENGTH = 4096;
// The same separator PagerDuty summaries use (U+2014), so an alert reads the same in both.
const TITLE_SEPARATOR = ` ${String.fromCodePoint(0x2014)} `;

export const INCIDENT_IO_SOURCE_URL_ERROR =
  "Enter the HTTPS URL of an incident.io HTTP alert source, like https://api.incident.io/v2/alert_events/http/<source-id>";

const INCIDENT_IO_SOURCE_PATH_PREFIX = "/v2/alert_events/http/";
const incidentIoSourceIdRegex = new RE2("^[A-Za-z0-9]{1,64}$");

const isIncidentIoSourceUrl = (value: string): boolean => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.hostname !== "api.incident.io") return false;
  if (url.username || url.password || url.search || url.hash || url.port) return false;
  if (!url.pathname.startsWith(INCIDENT_IO_SOURCE_PATH_PREFIX)) return false;
  return incidentIoSourceIdRegex.test(url.pathname.slice(INCIDENT_IO_SOURCE_PATH_PREFIX.length));
};

export const IncidentIoChannelConfigSchema = z.object({
  url: z
    .string()
    .trim()
    .max(2048, "The alert source URL cannot be longer than 2048 characters")
    .superRefine((value, ctx) => {
      let url: URL | undefined;
      try {
        url = new URL(value);
      } catch {
        url = undefined;
      }
      if (url?.searchParams.has("token")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Enter the alert source token in the Token field. Don't put it in the URL, because the URL is shown when the channel is read"
        });
        return;
      }
      if (!isIncidentIoSourceUrl(value)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: INCIDENT_IO_SOURCE_URL_ERROR });
      }
    }),
  token: z
    .string({ required_error: "Enter the alert source token" })
    .trim()
    .min(1, "Enter the alert source token")
    .max(4096, "The token cannot be longer than 4096 characters")
    .refine((value) => httpHeaderValueRegex.test(value), `The token ${UNSENDABLE_CHARACTER_MESSAGE}`)
});

type TIncidentIoEvent = {
  title: string;
  description?: string;
  deduplication_key: string;
  status: "firing";
  source_url: string;
  metadata: Record<string, string>;
};

const itemLine = (item: TAlertItem): string => {
  if (item.identifier) return item.title ? `${item.title} (${item.identifier})` : item.identifier;
  return item.title;
};

// One firing alert per target: the deduplication key is the alert and the target.
export const buildIncidentIoEvent = (payload: TAlertPayload, item: TAlertItem): TIncidentIoEvent => {
  const description = [payload.alert.description, itemLine(item)]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, INCIDENT_IO_DESCRIPTION_MAX_LENGTH);
  const metadata: Record<string, string> = {};
  (item.fields ?? []).forEach((field) => {
    if (field.label) metadata[field.label] = field.value;
  });
  metadata.alert_name = payload.alert.name;
  metadata.event = payload.eventKey;

  return {
    title: (item.summary ?? `${payload.summary}${TITLE_SEPARATOR}${item.title}`).slice(0, INCIDENT_IO_TITLE_MAX_LENGTH),
    ...(description ? { description } : {}),
    deduplication_key: `${payload.alert.id}:${item.id}`,
    status: "firing",
    source_url: item.url ?? payload.alert.viewUrl,
    metadata
  };
};

const normalizeUrl = (url: unknown): string | null => {
  if (typeof url !== "string") return null;
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
};

// Posts one firing alert per target to an incident.io HTTP alert source, reporting each target's outcome.
export class IncidentIoChannelSender implements TAlertChannelSender {
  readonly channelType = AlertChannelType.IncidentIo;

  readonly directed = false;

  readonly secretFields = ["token"];

  readonly configSchema = IncidentIoChannelConfigSchema;

  readonly maxTargetsPerRun = INCIDENT_IO_MAX_ALERTS_PER_RUN;

  constructor(private readonly incidentIoClient: TIncidentIoClient) {}

  // eslint-disable-next-line class-methods-use-this
  assertStoredSecretsReusable(incoming: Record<string, unknown>, stored: Record<string, unknown>): void {
    if (incoming.token || stored.token == null) return;

    const incomingUrl = normalizeUrl(incoming.url);
    if (incomingUrl === null || incomingUrl === normalizeUrl(stored.url)) return;

    throw new RuleViolationError({
      message:
        "Enter the alert source token again because the incident.io URL changed. The saved token is only sent to the URL it was saved with"
    });
  }

  async send({ channel, config, payload }: TChannelSendInput): Promise<TChannelSendResult> {
    const parsed = IncidentIoChannelConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new RuleViolationError({ message: parsed.error.issues.map((issue) => issue.message).join(", ") });
    }
    const { url, token } = parsed.data;

    const targetResults = await Promise.all(
      payload.items.map(async (item) => {
        const result = await this.incidentIoClient.sendEvent({
          url,
          token,
          event: buildIncidentIoEvent(payload, item)
        });
        if (result.success) return { targetId: item.id, success: true };
        logger.info(
          { channelId: channel.id, statusCode: result.statusCode, error: result.error },
          `Alert incident.io delivery failed [channelId=${channel.id}] [targetId=${item.id}]`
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
