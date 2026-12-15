import crypto from "node:crypto";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";

import { AlertChannelType, WebhookAuthType } from "../../../models/enums";
import {
  TAlertChannelSender,
  TAlertPayload,
  TChannelSendInput,
  TChannelSendResult,
  TWebhookClient
} from "../../dependencies";
import {
  buildWebhookChannelConfigSchema,
  TWebhookChannelConfig,
  WEBHOOK_AUTH_SECRET_FIELD_BY_TYPE
} from "./webhook-config";

type TAlertWebhookPayload = {
  specversion: "1.0";
  type: string;
  source: string;
  id: string;
  time: string;
  datacontenttype: "application/json";
  subject: string;
  data: {
    alert: {
      id: string;
      name: string;
      resourceType: string;
      resourceId?: string;
      condition?: string;
      description?: string;
    };
    items: TAlertPayload["items"];
    metadata: { totalItems: number; viewUrl: string };
  };
};

// A CloudEvents 1.0 envelope.
export const buildWebhookPayload = (payload: TAlertPayload): TAlertWebhookPayload => ({
  specversion: "1.0",
  type: payload.webhookType,
  source:
    payload.webhookSource ??
    (payload.alert.projectId
      ? `/projects/${payload.alert.projectId}/alerts/${payload.alert.id}`
      : `/alerts/${payload.alert.id}`),
  id: crypto.randomUUID(),
  time: new Date().toISOString(),
  datacontenttype: "application/json",
  subject: payload.eventKey,
  data: {
    alert: {
      id: payload.alert.id,
      name: payload.alert.name,
      resourceType: payload.alert.resourceType,
      ...(payload.alert.resourceId ? { resourceId: payload.alert.resourceId } : {}),
      ...(payload.alert.condition ? { condition: payload.alert.condition } : {}),
      ...(payload.alert.description ? { description: payload.alert.description } : {})
    },
    items: payload.items,
    metadata: {
      totalItems: payload.items.length,
      viewUrl: payload.alert.viewUrl
    }
  }
});

const normalizeUrl = (url: unknown): string | null => {
  if (typeof url !== "string") return null;
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
};

const buildAuthHeaders = (config: TWebhookChannelConfig): Record<string, string> => {
  switch (config.authType) {
    case WebhookAuthType.Bearer:
      return { Authorization: `Bearer ${config.authCredentials}` };
    case WebhookAuthType.Basic:
      return {
        Authorization: `Basic ${Buffer.from(`${config.basicUsername}:${config.basicPassword}`).toString("base64")}`
      };
    case WebhookAuthType.Header:
      return config.authHeaderName ? { [config.authHeaderName]: config.authHeaderValue ?? "" } : {};
    default:
      return {};
  }
};

const generateHmacSignature = (data: string, secret: string): string =>
  crypto.createHmac("sha256", secret).update(data).digest("hex");

// POSTs a CloudEvents envelope to the URL, signed when the channel has a signing secret.
export class WebhookChannelSender implements TAlertChannelSender {
  readonly channelType = AlertChannelType.Webhook;

  readonly directed = false;

  readonly secretFields = ["signingSecret", ...Object.values(WEBHOOK_AUTH_SECRET_FIELD_BY_TYPE)];

  readonly configSchema: ReturnType<typeof buildWebhookChannelConfigSchema>;

  constructor(
    private readonly webhookClient: TWebhookClient,
    allowHttp: boolean,
    isCloud: boolean
  ) {
    this.configSchema = buildWebhookChannelConfigSchema({ allowHttp, isCloud });
  }

  // eslint-disable-next-line class-methods-use-this
  assertStoredSecretsReusable(incoming: Record<string, unknown>, stored: Record<string, unknown>): void {
    const secretField = WEBHOOK_AUTH_SECRET_FIELD_BY_TYPE[incoming.authType as WebhookAuthType];
    if (!secretField || incoming[secretField] || stored[secretField] == null) return;

    const incomingUrl = normalizeUrl(incoming.url);
    if (incomingUrl === null || incomingUrl === normalizeUrl(stored.url)) return;

    throw new RuleViolationError({
      message:
        "Enter the authentication credentials again because the webhook URL changed. Saved credentials are only sent to the URL they were saved with"
    });
  }

  async send({ config: rawConfig, payload }: TChannelSendInput): Promise<TChannelSendResult> {
    // A channel saved while ALERT_WEBHOOK_ALLOW_HTTP was on fails here once it is turned off, so the server log and
    // the channel test need the readable issue rather than a raw Zod dump.
    const parsed = this.configSchema.safeParse(rawConfig);
    if (!parsed.success) {
      throw new RuleViolationError({ message: parsed.error.issues.map((issue) => issue.message).join(", ") });
    }
    const config = parsed.data;
    const body = JSON.stringify(buildWebhookPayload(payload));

    const headers: Record<string, string> = {
      ...Object.fromEntries((config.headers ?? []).map(({ key, value }) => [key, value])),
      ...buildAuthHeaders(config),
      "Content-Type": "application/json"
    };
    if (config.signingSecret) {
      const timestamp = Date.now();
      headers["x-infisical-signature"] =
        `t=${timestamp},v1=${generateHmacSignature(`${timestamp}.${body}`, config.signingSecret)}`;
    }

    const result = await this.webhookClient.post({ url: config.url, headers, body });
    // Thrown, as the channel always has: dispatch logs a thrown send and a channel test caps its message.
    if (!result.success) throw new ExternalSystemError({ message: result.error });
    return { success: true };
  }
}
