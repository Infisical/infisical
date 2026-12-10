import { AxiosError } from "axios";

import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { safeRequest } from "@app/lib/validator";

import {
  ALERT_CHANNEL_HTTP_TIMEOUT,
  IncidentIoChannelConfigSchema,
  TAlertChannelSendContext,
  TAlertItem,
  TAlertPayload,
  TChannelResult
} from "../alert-channel-types";

export const INCIDENT_IO_MAX_ALERTS_PER_RUN = 10;
const INCIDENT_IO_TITLE_MAX_LENGTH = 1024;
const INCIDENT_IO_DESCRIPTION_MAX_LENGTH = 4096;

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
    title: (item.summary ?? `${payload.summary} — ${item.title}`).slice(0, INCIDENT_IO_TITLE_MAX_LENGTH),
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

export const assertIncidentIoUrlUnchangedForKeptToken = (
  incomingConfig: Record<string, unknown>,
  storedConfig: Record<string, unknown>
) => {
  if (incomingConfig.token || storedConfig.token == null) return;

  const incomingUrl = normalizeUrl(incomingConfig.url);
  if (incomingUrl === null || incomingUrl === normalizeUrl(storedConfig.url)) return;

  throw new BadRequestError({
    message:
      "Enter the alert source token again because the incident.io URL changed. The saved token is only sent to the URL it was saved with"
  });
};

const triggerIncidentIoEvent = async (url: string, token: string, event: TIncidentIoEvent): Promise<void> => {
  await safeRequest.post(url, event, {
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    timeout: ALERT_CHANNEL_HTTP_TIMEOUT,
    signal: AbortSignal.timeout(ALERT_CHANNEL_HTTP_TIMEOUT)
  });
};

export const sendIncidentIoNotification = async (ctx: TAlertChannelSendContext): Promise<TChannelResult> => {
  const parsed = IncidentIoChannelConfigSchema.safeParse(ctx.config);
  if (!parsed.success) {
    throw new BadRequestError({ message: parsed.error.issues.map((issue) => issue.message).join(", ") });
  }
  const { url, token } = parsed.data;

  const targetResults = await Promise.all(
    ctx.payload.items.map(async (item) => {
      try {
        await triggerIncidentIoEvent(url, token, buildIncidentIoEvent(ctx.payload, item));
        return { targetId: item.id, success: true };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        logger.info(
          { channelId: ctx.channelId, statusCode: (err as AxiosError).response?.status, error },
          `Alert incident.io delivery failed [channelId=${ctx.channelId}] [targetId=${item.id}]`
        );
        return { targetId: item.id, success: false, error };
      }
    })
  );

  const errors = targetResults.filter((result) => !result.success && result.error).map((result) => result.error);
  if (errors.length > 0) {
    return { success: false, error: errors.join("; "), targetResults };
  }
  return { success: true, targetResults };
};
