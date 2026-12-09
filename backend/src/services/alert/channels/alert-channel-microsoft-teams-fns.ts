import { safeRequest } from "@app/lib/validator";

import {
  ALERT_CHANNEL_HTTP_TIMEOUT,
  MicrosoftTeamsChannelConfigSchema,
  TAlertChannelSendContext,
  TAlertItem,
  TAlertPayload,
  TChannelResult
} from "../alert-channel-types";

const MAX_ITEMS_DISPLAYED = 2;

const ADAPTIVE_CARD_MARKDOWN_CHARS = ["\\", "*", "_", "[", "]", "`", "~"] as const;

export const escapeAdaptiveCardText = (value: string): string =>
  ADAPTIVE_CARD_MARKDOWN_CHARS.reduce(
    (text, marker) => text.replaceAll(marker, `\\${marker}`),
    value
  );

type TAdaptiveCardFact = { title: string; value: string };

type TAdaptiveCardBody =
  | { type: "TextBlock"; text: string; wrap?: boolean; size?: string; weight?: string }
  | { type: "FactSet"; facts: TAdaptiveCardFact[] };

export type TMicrosoftTeamsPayload = {
  type: "message";
  attachments: Array<{
    contentType: "application/vnd.microsoft.card.adaptive";
    content: {
      type: "AdaptiveCard";
      $schema: string;
      version: string;
      body: TAdaptiveCardBody[];
      actions: Array<{ type: "Action.OpenUrl"; title: string; url: string }>;
    };
  }>;
};

const itemNameValue = (item: TAlertItem): string => {
  const name = item.title ? escapeAdaptiveCardText(item.title) : "N/A";
  return item.url ? `[${name}](${item.url})` : name;
};

const itemFacts = (item: TAlertItem): TAdaptiveCardFact[] => {
  const facts: TAdaptiveCardFact[] = [{ title: "Name", value: itemNameValue(item) }];
  if (item.identifier) facts.push({ title: "Identifier", value: escapeAdaptiveCardText(item.identifier) });
  (item.fields ?? []).forEach((field) => {
    facts.push({
      title: escapeAdaptiveCardText(field.label),
      value: escapeAdaptiveCardText(field.value)
    });
  });
  return facts;
};

export const buildMicrosoftTeamsPayload = (payload: TAlertPayload): TMicrosoftTeamsPayload => {
  const displayItems = payload.items.slice(0, MAX_ITEMS_DISPLAYED);
  const remainingCount = payload.items.length - displayItems.length;
  const headerText = `${payload.resourceKind} ${payload.eventLabel} Alert: ${escapeAdaptiveCardText(payload.alert.name)}`;

  const body: TAdaptiveCardBody[] = [
    { type: "TextBlock", size: "Medium", weight: "Bolder", text: headerText, wrap: true },
    { type: "TextBlock", text: escapeAdaptiveCardText(payload.summary), wrap: true }
  ];

  if (payload.alert.description) {
    body.push({ type: "TextBlock", text: escapeAdaptiveCardText(payload.alert.description), wrap: true });
  }

  displayItems.forEach((item) => {
    body.push({ type: "FactSet", facts: itemFacts(item) });
  });

  if (remainingCount > 0) {
    body.push({ type: "TextBlock", text: `+${remainingCount} more...`, wrap: true });
  }

  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          type: "AdaptiveCard",
          // Power Automate Workflows reject Adaptive Cards that omit $schema.
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          version: "1.2",
          body,
          actions: [{ type: "Action.OpenUrl", title: "View in Infisical", url: payload.alert.viewUrl }]
        }
      }
    ]
  };
};

const triggerMicrosoftTeamsWebhook = async (url: string, payload: TMicrosoftTeamsPayload): Promise<void> => {
  await safeRequest.post(url, payload, {
    headers: { "Content-Type": "application/json" },
    timeout: ALERT_CHANNEL_HTTP_TIMEOUT,
    signal: AbortSignal.timeout(ALERT_CHANNEL_HTTP_TIMEOUT)
  });
};

export const sendMicrosoftTeamsNotification = async (ctx: TAlertChannelSendContext): Promise<TChannelResult> => {
  const config = MicrosoftTeamsChannelConfigSchema.parse(ctx.config);
  const payload = buildMicrosoftTeamsPayload(ctx.payload);

  await triggerMicrosoftTeamsWebhook(config.webhookUrl, payload);
  return { success: true };
};
