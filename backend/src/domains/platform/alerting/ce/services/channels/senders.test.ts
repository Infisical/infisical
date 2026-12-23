import { validateHeaderValue } from "node:http";

import { render } from "@react-email/components";
import React from "react";
import { describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";
import { AlertNotificationTemplate } from "@app/services/smtp/emails/AlertNotificationTemplate";

import { AlertChannelType, DIRECTED_ALERT_CHANNEL_TYPES, WebhookAuthType } from "../../models/enums";
import { FakeAlertChannelCiphers } from "../../testing/fake-alert-channel-ciphers";
import { FakeIncidentIoClient } from "../../testing/fake-incident-io-client";
import { FakeMicrosoftTeamsWebhookClient } from "../../testing/fake-microsoft-teams-webhook-client";
import { FakePagerDutyClient } from "../../testing/fake-pagerduty-client";
import { FakeSlackWebhookClient } from "../../testing/fake-slack-webhook-client";
import { FakeWebhookClient } from "../../testing/fake-webhook-client";
import { InMemoryAlertSlackMessageStore } from "../../testing/in-memory-alert-slack-message-store";
import { TAlertPayload, TChannelSendInput } from "../dependencies";
import { buildIncidentIoEvent, IncidentIoChannelConfigSchema } from "./incident-io/sender";
import { buildMicrosoftTeamsPayload } from "./microsoft-teams/microsoft-teams-payload";
import { MicrosoftTeamsChannelConfigSchema } from "./microsoft-teams/sender";
import { buildPagerDutyEvent } from "./pagerduty/sender";
import { buildAlertChannelSenders } from "./senders";
import { SlackChannelConfigSchema } from "./slack/sender";
import { buildSlackPayload } from "./slack/slack-payload";
import { buildWebhookPayload } from "./webhook/sender";
import { WEBHOOK_MAX_HEADERS_LENGTH } from "./webhook/webhook-config";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const samplePayload = (): TAlertPayload => ({
  alert: {
    id: "alert-1",
    name: "prod-cert-expiry",
    orgId: "org-1",
    projectId: "proj-1",
    resourceType: "pki.certificate",
    condition: "30d",
    viewUrl: "https://app.infisical.com/inventory"
  },
  eventKey: "pki.certificate.expiration",
  eventLabel: "Expiration",
  webhookType: "com.infisical.pki.certificate.expiration",
  resourceKind: "Certificate",
  resourceOwnerKind: "Certificate Authority",
  severity: "warning",
  summary: "2 certificates expiring within 30d",
  items: [
    {
      id: "cert-a",
      title: "api.prod.example.com",
      identifier: "4B:3E:2F:A1",
      fields: [
        { label: "Expires", value: "2025-11-12" },
        { label: "Days Until Expiry", value: "7" }
      ]
    },
    {
      id: "cert-b",
      title: "web.example.com",
      identifier: "8A:7F:1C:E4",
      fields: [{ label: "Expires", value: "2025-11-10" }]
    }
  ]
});

const buildSenders = ({ allowHttpWebhooks = false, isCloud = false } = {}) => {
  const mailer = new FakeMailer();
  const webhookClient = new FakeWebhookClient();
  const slackWebhookClient = new FakeSlackWebhookClient();
  const microsoftTeamsWebhookClient = new FakeMicrosoftTeamsWebhookClient();
  const pagerDutyClient = new FakePagerDutyClient();
  const incidentIoClient = new FakeIncidentIoClient();
  const senders = buildAlertChannelSenders({
    mailer,
    slackWebhookClient,
    microsoftTeamsWebhookClient,
    webhookClient,
    pagerDutyClient,
    incidentIoClient,
    chatDeliveryService: new FakeChatDeliveryService(),
    workflowIntegrationService: new FakeWorkflowIntegrationService(),
    ciphers: new FakeAlertChannelCiphers(),
    alertSlackMessageStore: new InMemoryAlertSlackMessageStore(() => null),
    allowHttpWebhooks,
    isCloud
  });
  return {
    senders,
    mailer,
    webhookClient,
    slackWebhookClient,
    microsoftTeamsWebhookClient,
    pagerDutyClient,
    incidentIoClient
  };
};

const sendInput = (overrides: Partial<TChannelSendInput> = {}): TChannelSendInput => ({
  channel: { id: "chan-1", orgId: "org-1", projectId: "proj-1", alertId: "alert-1" },
  config: {},
  payload: samplePayload(),
  ...overrides
});

const CERT_A_URL = "https://app.infisical.com/organizations/org-1/cert-manager/certificates/cert-a";

const payloadWithFirstItemUrl = (): TAlertPayload => {
  const payload = samplePayload();
  payload.items[0].url = CERT_A_URL;
  return payload;
};

const withDescription = (description: string): TAlertPayload => {
  const payload = samplePayload();
  payload.alert.description = description;
  return payload;
};

const emailSubstitutions = async (payload: TAlertPayload) => {
  const { senders, mailer } = buildSenders();
  await senders[AlertChannelType.Email].send(sendInput({ payload, recipients: [{ email: "user@example.com" }] }));
  return mailer.sent[0]?.substitutions as Record<string, unknown> | undefined;
};

const renderEmail = async (payload: TAlertPayload) =>
  render(
    React.createElement(AlertNotificationTemplate, {
      ...(await emailSubstitutions(payload)),
      siteUrl: "https://app.infisical.com"
    } as React.ComponentProps<typeof AlertNotificationTemplate>)
  );

describe("buildAlertChannelSenders", () => {
  test("should key each sender by its own type", () => {
    // Setup
    const { senders } = buildSenders();

    // Action
    const types = Object.entries(senders).map(([key, sender]) => [key, sender.channelType]);

    // Assert
    types.forEach(([key, channelType]) => expect(channelType).toBe(key));
    expect(types).toHaveLength(7);
  });

  test("should mark only email as directed", () => {
    // Setup
    const { senders } = buildSenders();

    // Action
    const directed = Object.values(senders).filter((sender) => sender.directed);

    // Assert
    expect(directed.map((sender) => sender.channelType)).toEqual([AlertChannelType.Email]);
  });

  // The stores read the constant instead of the senders, so it has to track the senders' directed flags.
  test("should agree with DIRECTED_ALERT_CHANNEL_TYPES", () => {
    // Setup
    const { senders } = buildSenders();

    // Action
    const fromSenders = Object.values(senders)
      .filter((sender) => sender.directed)
      .map((sender) => sender.channelType as string);

    // Assert
    expect([...DIRECTED_ALERT_CHANNEL_TYPES].sort()).toEqual(fromSenders.sort());
  });

  test("should cap PagerDuty and incident.io and redact each channel's secrets", () => {
    // Setup
    const { senders } = buildSenders();

    // Action
    const secrets = Object.fromEntries(
      Object.values(senders).map((sender) => [sender.channelType, sender.secretFields])
    );

    // Assert
    expect(senders[AlertChannelType.PagerDuty].maxTargetsPerRun).toBe(10);
    expect(senders[AlertChannelType.IncidentIo].maxTargetsPerRun).toBe(10);
    expect(secrets).toEqual({
      [AlertChannelType.Email]: [],
      [AlertChannelType.Slack]: ["webhookUrl"],
      [AlertChannelType.SlackApp]: [],
      [AlertChannelType.Webhook]: ["signingSecret", "authCredentials", "basicPassword", "authHeaderValue"],
      [AlertChannelType.PagerDuty]: ["integrationKey"],
      [AlertChannelType.MicrosoftTeams]: ["webhookUrl"],
      [AlertChannelType.IncidentIo]: ["token"]
    });
  });
});

describe("item links", () => {
  test("should link an email item's title only when the item has a url, and keep the overview button", async () => {
    // Action
    const html = await renderEmail(payloadWithFirstItemUrl());

    // Assert
    expect(html).toContain(`href="${CERT_A_URL}"`);
    expect(html).toContain(">api.prod.example.com</a>");
    expect(html).not.toContain(">web.example.com</a>");
    expect(html).toContain('href="https://app.infisical.com/inventory"');
  });

  test("should link a slack item's name only when the item has a url, and keep the overview button", () => {
    // Action
    const blocks = buildSlackPayload(payloadWithFirstItemUrl()).attachments?.[0].blocks ?? [];

    // Assert
    const names = blocks.flatMap((block) =>
      block.type === "section" && "fields" in block && block.fields ? [block.fields[0].text] : []
    );
    expect(names).toEqual([`*Name:*\n<${CERT_A_URL}|api.prod.example.com>`, "*Name:*\nweb.example.com"]);
    expect(JSON.stringify(blocks.find((block) => block.type === "actions"))).toContain(
      '"url":"https://app.infisical.com/inventory"'
    );
  });

  test("should still escape a linked slack name", () => {
    // Setup
    const payload = payloadWithFirstItemUrl();
    payload.items[0].title = "<!channel> a&b";

    // Action
    const fields = buildSlackPayload(payload).attachments?.[0].blocks.find(
      (block) => block.type === "section" && "fields" in block
    );

    // Assert
    expect(JSON.stringify(fields)).toContain(`<${CERT_A_URL}|&lt;!channel&gt; a&amp;b>`);
  });

  test("should include the url on the webhook items that have one", () => {
    // Action
    const { items } = buildWebhookPayload(payloadWithFirstItemUrl()).data;

    // Assert
    expect(items[0].url).toBe(CERT_A_URL);
    expect(items[1]).not.toHaveProperty("url");
  });
});

describe("alert description", () => {
  test.each(["\r\n", "\n"])(
    "should show the email description below the summary, keeping %j line breaks",
    async (lineBreak) => {
      // Action
      const html = await renderEmail(withDescription(`Renew it before Friday.${lineBreak}Then tell #pki-ops.`));

      // Assert
      expect(html).toMatch(/Renew it before Friday\.<br\s*\/?>Then tell #pki-ops\./);
      // Without it, one long URL widens the whole email past a phone screen.
      expect(html).toMatch(/overflow-wrap:anywhere[^>]*>Renew it before Friday/);
      // The summary is also the email's preview text, so the body copy is its last occurrence.
      const descriptionAt = html.indexOf("Renew it before Friday.");
      expect(html.lastIndexOf(samplePayload().summary)).toBeLessThan(descriptionAt);
      expect(descriptionAt).toBeLessThan(html.indexOf(samplePayload().items[0].title));
    }
  );

  test("should escape markup in the email description", async () => {
    // Action
    const escaped = await renderEmail(withDescription("<b>x</b>"));

    // Assert
    expect(escaped).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(escaped).not.toContain("<b>x</b>");
  });

  test("should send no email description when the alert has none", async () => {
    // Action
    const substitutions = await emailSubstitutions(samplePayload());

    // Assert
    expect(substitutions?.summary).toBe(samplePayload().summary);
    expect(substitutions?.description).toBeUndefined();
  });

  test("should show the slack description verbatim in a plain_text block right after the summary", () => {
    // Action
    const blocks = buildSlackPayload(withDescription("*bold* & <x>")).attachments?.[0].blocks ?? [];

    // Assert
    expect(blocks[1]).toEqual({ type: "section", text: { type: "plain_text", text: "*bold* & <x>", emoji: true } });
  });

  test("should put the description, escaped, in the slack text that previews and screen readers get", () => {
    // Setup
    const { summary } = samplePayload();

    // Action
    const { text } = buildSlackPayload(withDescription("Renew it.\n<!channel> & co"));

    // Assert
    expect(text?.endsWith(`${summary}\nRenew it.\n&lt;!channel&gt; &amp; co`)).toBe(true);
    expect(buildSlackPayload(samplePayload()).text?.endsWith(summary)).toBe(true);
  });

  test("should add no slack block when the alert has no description", () => {
    // Action
    const withBlock = buildSlackPayload(withDescription("Page the on-call.")).attachments?.[0].blocks ?? [];
    const without = buildSlackPayload(samplePayload()).attachments?.[0].blocks ?? [];

    // Assert
    expect(without).toEqual([withBlock[0], ...withBlock.slice(2)]);
  });

  test("should carry the description on the webhook's data.alert, and omit the key without one", () => {
    // Action
    const described = buildWebhookPayload(withDescription("Page the on-call."));

    // Assert
    expect(described.data.alert.description).toBe("Page the on-call.");
    expect(buildWebhookPayload(samplePayload()).data.alert.description).toBeUndefined();
  });

  test("should carry the description in pagerduty custom_details, and omit the key without one", () => {
    // Setup
    const payload = withDescription("Page the on-call.");
    const plain = samplePayload();

    // Action
    const described = buildPagerDutyEvent(payload, payload.items[0], "a".repeat(32));
    const undescribed = buildPagerDutyEvent(plain, plain.items[0], "a".repeat(32));

    // Assert
    expect(described.payload.custom_details.description).toBe("Page the on-call.");
    expect(undescribed.payload.custom_details.description).toBeUndefined();
  });
});

describe("buildWebhookPayload", () => {
  test("should wrap the payload in a CloudEvents 1.0 envelope", () => {
    // Action
    const webhook = buildWebhookPayload(samplePayload());

    // Assert
    expect(webhook.specversion).toBe("1.0");
    expect(webhook.type).toBe("com.infisical.pki.certificate.expiration");
    expect(webhook.subject).toBe("pki.certificate.expiration");
    expect(webhook.source).toBe("/projects/proj-1/alerts/alert-1");
    expect(webhook.data.metadata.totalItems).toBe(2);
    expect(webhook.data.items).toHaveLength(2);
    expect(webhook.data.alert.condition).toBe("30d");
  });

  test("should carry each item's typed resource for receivers that act on it", () => {
    // Setup
    const payload = samplePayload();
    payload.items[0].resource = { serialNumber: "abc", notAfter: "2026-10-04T23:59:00.000Z" };

    // Action
    const webhook = buildWebhookPayload(payload);

    // Assert
    expect(webhook.data.items[0].resource).toEqual({ serialNumber: "abc", notAfter: "2026-10-04T23:59:00.000Z" });
  });

  test("should prefer the provider's source and expose the alert's resource id", () => {
    // Setup
    const payload = samplePayload();
    payload.webhookSource = "/applications/app-1/alerts/alert-1";
    payload.alert.resourceId = "app-1";

    // Action
    const webhook = buildWebhookPayload(payload);

    // Assert
    expect(webhook.source).toBe("/applications/app-1/alerts/alert-1");
    expect(webhook.data.alert.resourceId).toBe("app-1");
    expect(buildWebhookPayload(samplePayload()).data.alert).not.toHaveProperty("resourceId");
  });

  test("should use a project-less source when there is no project", () => {
    // Setup
    const payload = samplePayload();
    payload.alert.projectId = undefined;

    // Action
    const webhook = buildWebhookPayload(payload);

    // Assert
    expect(webhook.source).toBe("/alerts/alert-1");
  });
});

describe("buildSlackPayload", () => {
  test("should build a header, a colored attachment and a view button", () => {
    // Action
    const slack = buildSlackPayload(samplePayload());

    // Assert
    expect(slack.blocks[0].type).toBe("header");
    expect(slack.attachments?.[0].color).toBe("#f0b429");
    expect(slack.attachments?.[0].blocks.some((block) => block.type === "actions")).toBe(true);
  });

  test("should cap displayed items at 2 and add a +more indicator", () => {
    // Setup
    const payload = samplePayload();
    payload.items.push({ id: "cert-c", title: "extra.example.com" });

    // Action
    const slack = buildSlackPayload(payload);

    // Assert
    expect(slack.attachments?.[0].blocks.find((block) => block.type === "context")).toBeDefined();
  });

  test("should escape Slack control characters in resource-controlled values", () => {
    // Setup
    const payload = samplePayload();
    payload.alert.name = "<!channel> ping";
    payload.items[0].title = "<https://evil.com|View in Infisical>";
    payload.items[0].fields = [{ label: "Note", value: "a & b < c > d" }];

    // Action
    const slack = buildSlackPayload(payload);

    // Assert
    const mrkdwn = JSON.stringify({ text: slack.text, attachments: slack.attachments });
    expect(mrkdwn).not.toContain("<!channel>");
    expect(mrkdwn).not.toContain("<https://evil.com|");
    expect(mrkdwn).toContain("&lt;!channel&gt;");
    expect(mrkdwn).toContain("a &amp; b &lt; c &gt; d");
    // The plain_text header does not parse markup, so it keeps the raw value.
    expect(slack.blocks[0]).toMatchObject({
      type: "header",
      text: { text: expect.stringContaining("<!channel> ping") as unknown }
    });
  });
});

describe("buildPagerDutyEvent", () => {
  test("should use a per-target dedup key so each target is its own incident", () => {
    // Setup
    const payload = samplePayload();

    // Action
    const first = buildPagerDutyEvent(payload, payload.items[0], "a".repeat(32));
    const second = buildPagerDutyEvent(payload, payload.items[1], "a".repeat(32));

    // Assert
    expect(first.dedup_key).toBe("alert-1:cert-a");
    expect(second.dedup_key).toBe("alert-1:cert-b");
  });

  test("should carry the provider's severity and the target's own fields", () => {
    // Setup
    const payload = samplePayload();

    // Action
    const event = buildPagerDutyEvent(payload, payload.items[0], "a".repeat(32));

    // Assert
    expect(event.routing_key).toBe("a".repeat(32));
    expect(event.payload.severity).toBe("warning");
    expect(event.payload.custom_details.title).toBe("api.prod.example.com");
    expect(event.payload.custom_details.identifier).toBe("4B:3E:2F:A1");
    expect(event.payload.custom_details.fields.Expires).toBe("2025-11-12");
  });

  test("should use the target's own summary and severity when the provider sets them", () => {
    // Setup
    const payload = samplePayload();
    const item = {
      ...payload.items[1],
      summary: "Certificate 'web.example.com' expires on November 10, 2025",
      severity: "info" as const
    };

    // Action
    const event = buildPagerDutyEvent(payload, item, "a".repeat(32));

    // Assert
    expect(event.payload.summary).toBe("Certificate 'web.example.com' expires on November 10, 2025");
    expect(event.payload.severity).toBe("info");
  });

  test("should fall back to the alert summary and severity for targets without their own", () => {
    // Setup
    const payload = samplePayload();

    // Action
    const event = buildPagerDutyEvent(payload, payload.items[0], "a".repeat(32));

    // Assert
    expect(event.payload.summary).toBe(
      `2 certificates expiring within 30d ${String.fromCodePoint(0x2014)} api.prod.example.com`
    );
    expect(event.payload.severity).toBe("warning");
  });
});

describe("PagerDutyChannelSender.send", () => {
  test("should trigger one incident per target and report each target's outcome", async () => {
    // Setup
    const { senders, pagerDutyClient } = buildSenders();
    pagerDutyClient.failDedupKeys.set("alert-1:cert-b", "Request failed with status code 400");

    // Action
    const result = await senders[AlertChannelType.PagerDuty].send(
      sendInput({ config: { integrationKey: "a".repeat(32) } })
    );

    // Assert
    expect(pagerDutyClient.events).toHaveLength(2);
    expect(result).toEqual({
      success: false,
      error: "Request failed with status code 400",
      targetResults: [
        { targetId: "cert-a", success: true },
        { targetId: "cert-b", success: false, error: "Request failed with status code 400" }
      ]
    });
  });
});

describe("WebhookChannelSender.configSchema headers", () => {
  const withHeaders = (headers: unknown) =>
    buildSenders().senders[AlertChannelType.Webhook].configSchema.safeParse({
      url: "https://example.com/hook",
      headers
    });

  test("should reject the headers Infisical sets itself", () => {
    // Action
    const result = withHeaders([{ key: "Content-Type", value: "text/plain" }]);

    // Assert
    expect(result.error?.issues[0].message).toBe("Header 'Content-Type' is set by Infisical and cannot be overridden");
    ["X-Infisical-Signature", "Content-Length", "Transfer-Encoding", "Connection", "Host"].forEach((key) => {
      expect(withHeaders([{ key, value: "x" }]).success).toBe(false);
    });
  });

  test("should send people to Authentication for the Authorization header", () => {
    // Action
    const result = withHeaders([{ key: "authorization", value: "Bearer abc" }]);

    // Assert
    expect(result.error?.issues[0].message).toBe("Use Authentication to set the 'Authorization' header");
  });

  test("should reject duplicate names regardless of case", () => {
    // Action
    const result = withHeaders([
      { key: "X-Env", value: "a" },
      { key: "x-env", value: "b" }
    ]);

    // Assert
    expect(result.error?.issues[0].message).toBe("Header names must be unique");
  });

  test("should reject names that are not HTTP tokens", () => {
    // Action
    const result = withHeaders([{ key: "X Bad", value: "a" }]);

    // Assert
    expect(result.success).toBe(false);
  });

  test("should accept exactly the header values Node can send", () => {
    // Setup
    const values = [
      "Bearer abc123",
      "a\tb",
      "café",
      "a b",
      "a\r\nX-Injected: b",
      "a\u0000b",
      "a\u001bb",
      "a\u007fb",
      "10€",
      "привет",
      "ok👍",
      "abc​def"
    ];
    const sendable = (value: string) => {
      try {
        validateHeaderValue("X-Test", value);
        return true;
      } catch {
        return false;
      }
    };

    // Action
    const accepted = values.map((value) => withHeaders([{ key: "X-Test", value }]).success);

    // Assert
    expect(accepted).toEqual(values.map(sendable));
  });

  test("should name the header whose value can't be sent", () => {
    // Action
    const result = withHeaders([{ key: "X-Env", value: "prod​" }]);

    // Assert
    expect(result.error?.issues[0].message).toBe(
      "The value for header 'X-Env' has a character that can't be sent in an HTTP header, such as an emoji, a control character, or an invisible space. Re-enter the value"
    );
  });
});

describe("WebhookChannelSender.configSchema authentication", () => {
  const parse = (config: Record<string, unknown>) =>
    buildSenders().senders[AlertChannelType.Webhook].configSchema.safeParse({
      url: "https://example.com/hook",
      ...config
    });

  test("should require the fields of the chosen type", () => {
    // Action
    const bearer = parse({ authType: WebhookAuthType.Bearer });
    const basic = parse({ authType: WebhookAuthType.Basic, basicUsername: "ops" });
    const header = parse({ authType: WebhookAuthType.Header, authHeaderValue: "k" });

    // Assert
    expect(bearer.error?.issues[0].message).toBe("Enter a token for bearer authentication");
    expect(basic.error?.issues[0].message).toBe("Enter a password for basic authentication");
    expect(header.error?.issues[0].message).toBe("Enter a header name for API key authentication");
  });

  test("should drop the fields of authentication types that are not in use", () => {
    // Action
    const result = parse({
      authType: WebhookAuthType.Basic,
      basicUsername: "ops",
      basicPassword: "pw",
      authCredentials: "stale-token"
    });

    // Assert
    expect(result.data).toEqual({
      url: "https://example.com/hook",
      authType: WebhookAuthType.Basic,
      basicUsername: "ops",
      basicPassword: "pw"
    });
    expect(parse({ authCredentials: "stale-token" }).data).toEqual({ url: "https://example.com/hook" });
  });

  test("should reject a basic auth username with a colon", () => {
    // Action
    const result = parse({ authType: WebhookAuthType.Basic, basicUsername: "a:b", basicPassword: "pw" });

    // Assert
    expect(result.error?.issues[0].message).toBe("The username cannot contain ':'");
  });

  test("should reject a custom header that repeats the API key header", () => {
    // Action
    const result = parse({
      authType: WebhookAuthType.Header,
      authHeaderName: "X-API-Key",
      authHeaderValue: "k",
      headers: [{ key: "x-api-key", value: "other" }]
    });

    // Assert
    expect(result.error?.issues[0].message).toBe("Header 'X-API-Key' is already set by Authentication");
  });

  test("should count authentication toward the combined header length", () => {
    // Setup
    const authCredentials = "a".repeat(WEBHOOK_MAX_HEADERS_LENGTH - "X-Env".length - "prod".length);
    const headers = [{ key: "X-Env", value: "prod" }];

    // Action
    const fits = parse({ authType: WebhookAuthType.Bearer, authCredentials, headers });
    const over = parse({ authType: WebhookAuthType.Bearer, authCredentials: `${authCredentials}a`, headers });

    // Assert
    expect(fits.success).toBe(true);
    expect(over.error?.issues[0].message).toBe(
      `Authentication and custom headers can add up to at most ${WEBHOOK_MAX_HEADERS_LENGTH} characters`
    );
  });
});

describe("WebhookChannelSender.assertStoredSecretsReusable", () => {
  const stored = {
    url: "https://api.example.com/sources/abc",
    authType: WebhookAuthType.Bearer,
    authCredentials: "abc"
  };
  const assertReusable = (incoming: Record<string, unknown>, storedConfig: Record<string, unknown> = stored) =>
    buildSenders().senders[AlertChannelType.Webhook].assertStoredSecretsReusable?.(incoming, storedConfig);

  test("should refuse to keep saved credentials when the URL changed, even on the same host", () => {
    // Action
    const act = () =>
      assertReusable({ url: "https://api.example.com/sources/attacker", authType: WebhookAuthType.Bearer });

    // Assert
    expect(act).toThrow(
      new RuleViolationError({
        message:
          "Enter the authentication credentials again because the webhook URL changed. Saved credentials are only sent to the URL they were saved with"
      })
    );
  });

  test("should allow a changed URL when the credentials are entered again", () => {
    // Action
    const act = () =>
      assertReusable({
        url: "https://other.example.com/hook",
        authType: WebhookAuthType.Bearer,
        authCredentials: "new"
      });

    // Assert
    expect(act).not.toThrow();
  });

  test("should keep saved credentials when only the host case differs", () => {
    // Action
    const act = () => assertReusable({ url: "https://API.example.com/sources/abc", authType: WebhookAuthType.Bearer });

    // Assert
    expect(act).not.toThrow();
  });

  test("should keep the signing secret on a URL change, since it is never sent", () => {
    // Action
    const act = () =>
      assertReusable(
        { url: "https://other.example.com/hook" },
        { url: "https://example.com/hook", signingSecret: "s3cr3t" }
      );

    // Assert
    expect(act).not.toThrow();
  });
});

describe("WebhookChannelSender.send", () => {
  const send = async (config: Record<string, unknown>) => {
    const { senders, webhookClient } = buildSenders();
    await senders[AlertChannelType.Webhook].send(sendInput({ config: { url: "https://example.com/hook", ...config } }));
    return webhookClient.requests[0];
  };

  test("should send the custom headers next to the ones Infisical sets, signed over the body sent", async () => {
    // Action
    const request = await send({ signingSecret: "s3cr3t", headers: [{ key: "X-Env", value: "prod" }] });

    // Assert
    expect(request.url).toBe("https://example.com/hook");
    expect(request.headers).toMatchObject({ "X-Env": "prod", "Content-Type": "application/json" });
    const [, timestamp, signature] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(request.headers["x-infisical-signature"]) ?? [];
    const { createHmac } = await import("node:crypto");
    expect(signature).toBe(createHmac("sha256", "s3cr3t").update(`${timestamp}.${request.body}`).digest("hex"));
    expect(JSON.parse(request.body)).toMatchObject({ specversion: "1.0", subject: "pki.certificate.expiration" });
  });

  test("should send each authentication type", async () => {
    // Action
    const bearer = await send({ authType: WebhookAuthType.Bearer, authCredentials: "abc" });
    const basic = await send({ authType: WebhookAuthType.Basic, basicUsername: "ops", basicPassword: "pw" });
    const header = await send({ authType: WebhookAuthType.Header, authHeaderName: "X-API-Key", authHeaderValue: "k" });

    // Assert
    expect(bearer.headers).toMatchObject({ Authorization: "Bearer abc" });
    expect(basic.headers).toMatchObject({ Authorization: `Basic ${Buffer.from("ops:pw").toString("base64")}` });
    expect(header.headers).toMatchObject({ "X-API-Key": "k" });
  });

  test("should throw the client's error when the delivery fails", async () => {
    // Setup
    const { senders, webhookClient } = buildSenders();
    webhookClient.result = { success: false, error: "Request failed with status code 502" };

    // Action
    const result = senders[AlertChannelType.Webhook].send(sendInput({ config: { url: "https://example.com/hook" } }));

    // Assert
    await expect(result).rejects.toThrow("Request failed with status code 502");
  });

  test("should fail a stored HTTP channel readably once the HTTP flag is off", async () => {
    // Setup
    const { senders, webhookClient } = buildSenders();

    // Action
    const result = senders[AlertChannelType.Webhook].send(sendInput({ config: { url: "http://example.com/hook" } }));

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(/^Webhook URL must use HTTPS\. If you are self-hosting/);
    expect(webhookClient.requests).toHaveLength(0);
  });
});

describe("webhook self-hosting flags", () => {
  const schemeError = (url: string, flags: { allowHttpWebhooks?: boolean; isCloud?: boolean } = {}) =>
    buildSenders(flags)
      .senders[AlertChannelType.Webhook].configSchema.safeParse({ url })
      .error?.issues.map((issue) => issue.message);

  test("should refuse HTTP by default and name the flag on self-hosted", () => {
    // Action
    const errors = schemeError("http://example.com/hook");

    // Assert
    expect(errors).toEqual([expect.stringContaining("'ALERT_WEBHOOK_ALLOW_HTTP'")]);
  });

  test("should refuse HTTP on cloud without mentioning environment variables", () => {
    // Action
    const errors = schemeError("http://example.com/hook", { isCloud: true });

    // Assert
    expect(errors).toEqual(["Webhook URL must use HTTPS."]);
  });

  test("should accept HTTP with ALERT_WEBHOOK_ALLOW_HTTP, but no other scheme", () => {
    // Action
    const http = schemeError("http://example.com/hook", { allowHttpWebhooks: true });
    const ftp = schemeError("ftp://example.com/hook", { allowHttpWebhooks: true });

    // Assert
    expect(http).toBeUndefined();
    expect(ftp).toBeDefined();
  });

  test("should leave Slack strict with HTTP allowed", () => {
    // Action
    const result = buildSenders({ allowHttpWebhooks: true }).senders[AlertChannelType.Slack].configSchema.safeParse({
      webhookUrl: "http://hooks.slack.com/services/T/B/x"
    });

    // Assert
    expect(result.success).toBe(false);
  });

  test("should leave Microsoft Teams strict with HTTP allowed", () => {
    // Action
    const result = buildSenders({ allowHttpWebhooks: true }).senders[
      AlertChannelType.MicrosoftTeams
    ].configSchema.safeParse({ webhookUrl: "http://contoso.webhook.office.com/webhookb2/x" });

    // Assert
    expect(result.success).toBe(false);
  });
});

describe("SlackChannelConfigSchema", () => {
  test("should reject a lookalike host", () => {
    // Action
    const result = SlackChannelConfigSchema.safeParse({ webhookUrl: "https://hooks.slack.com.evil.com/x" });

    // Assert
    expect(result.success).toBe(false);
  });

  test("should reject non-https", () => {
    // Action
    const result = SlackChannelConfigSchema.safeParse({ webhookUrl: "http://hooks.slack.com/x" });

    // Assert
    expect(result.success).toBe(false);
  });

  test("should accept a valid hooks.slack.com https URL", () => {
    // Action
    const result = SlackChannelConfigSchema.safeParse({ webhookUrl: "https://hooks.slack.com/services/T/B/x" });

    // Assert
    expect(result.success).toBe(true);
  });
});

describe("SlackChannelSender.send", () => {
  test("should post the Slack payload to the webhook URL", async () => {
    // Setup
    const { senders, slackWebhookClient } = buildSenders();

    // Action
    const result = await senders[AlertChannelType.Slack].send(
      sendInput({ config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" } })
    );

    // Assert
    expect(result).toEqual({ success: true });
    expect(slackWebhookClient.posts).toEqual([
      { webhookUrl: "https://hooks.slack.com/services/T/B/x", payload: buildSlackPayload(samplePayload()) }
    ]);
  });

  test("should throw the client's error when the post fails", async () => {
    // Setup
    const { senders, slackWebhookClient } = buildSenders();
    slackWebhookClient.result = { success: false, error: "Request failed with status code 404" };

    // Action
    const result = senders[AlertChannelType.Slack].send(
      sendInput({ config: { webhookUrl: "https://hooks.slack.com/services/T/B/x" } })
    );

    // Assert
    await expect(result).rejects.toThrow("Request failed with status code 404");
  });
});

describe("EmailChannelSender.send", () => {
  test("should deliver to the recipient's address with the alert's subject", async () => {
    // Setup
    const { senders, mailer } = buildSenders();

    // Action
    const result = await senders[AlertChannelType.Email].send(
      sendInput({ recipients: [{ userId: "u1", email: "user@example.com" }] })
    );

    // Assert
    expect(result).toEqual({ success: true });
    expect(mailer.sent).toMatchObject([
      { recipients: ["user@example.com"], subjectLine: "Infisical Certificate Expiration Alert" }
    ]);
  });

  test("should deliver to an email address recipient with no user id", async () => {
    // Setup
    const { senders, mailer } = buildSenders();

    // Action
    await senders[AlertChannelType.Email].send(sendInput({ recipients: [{ email: "external@example.com" }] }));

    // Assert
    expect(mailer.sent[0].recipients).toEqual(["external@example.com"]);
  });

  test("should address one message to every recipient and report the ones the server refused", async () => {
    // Setup
    const { senders, mailer } = buildSenders();
    mailer.rejectedAddresses = ["b@example.com"];

    // Action
    const result = await senders[AlertChannelType.Email].send(
      sendInput({ recipients: [{ email: "a@example.com" }, { email: "b@example.com" }] })
    );

    // Assert
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0].recipients).toEqual(["a@example.com", "b@example.com"]);
    expect(result).toEqual({ success: true, rejectedRecipients: ["b@example.com"] });
  });

  test("should name the SMTP error code when the error has no message", async () => {
    // Setup
    const { senders, mailer } = buildSenders();
    mailer.failWith = Object.assign(new Error(""), { code: "ECONNECTION" });

    // Action
    const result = await senders[AlertChannelType.Email].send(sendInput({ recipients: [{ email: "a@example.com" }] }));

    // Assert
    expect(result).toEqual({ success: false, error: "Delivery failed (ECONNECTION)" });
  });

  test("should list at most 50 items and count the rest so a large run renders quickly", async () => {
    // Setup
    const payload = samplePayload();
    payload.items = Array.from({ length: 120 }, (_, index) => ({
      id: `cert-${index}`,
      title: `cert-${index}.example.com`
    }));

    // Action
    const substitutions = await emailSubstitutions(payload);

    // Assert
    expect(substitutions?.items).toHaveLength(50);
    expect(substitutions?.remainingCount).toBe(70);
  });

  test("should show every item and no remainder when the run is small", async () => {
    // Action
    const substitutions = await emailSubstitutions(samplePayload());

    // Assert
    expect(substitutions?.items).toHaveLength(2);
    expect(substitutions?.remainingCount).toBe(0);
  });

  test("should fail when there is no recipient", async () => {
    // Setup
    const { senders } = buildSenders();

    // Action
    const result = await senders[AlertChannelType.Email].send(sendInput());

    // Assert
    expect(result).toEqual({ success: false, error: "No recipient for email channel" });
  });

  // SMTP submission has no idempotency key, so a retry across an ambiguous failure would deliver the same alert twice.
  test("should attempt a failing send once and report the error rather than retrying", async () => {
    // Setup
    const { senders, mailer } = buildSenders();
    let attempts = 0;
    mailer.sendMail = async () => {
      attempts += 1;
      throw new Error("connection timeout");
    };

    // Action
    const result = await senders[AlertChannelType.Email].send(
      sendInput({ recipients: [{ email: "user@example.com" }] })
    );

    // Assert
    expect(attempts).toBe(1);
    expect(result).toEqual({ success: false, error: "connection timeout" });
  });
});

describe("buildMicrosoftTeamsPayload", () => {
  const card = (payload: TAlertPayload) => buildMicrosoftTeamsPayload(payload).attachments[0].content;
  const itemNames = (payload: TAlertPayload) =>
    card(payload)
      .body.filter((block) => block.type === "FactSet")
      .map((block) => block.facts[0].value);

  test("should build an Adaptive Card envelope with a view button", () => {
    // Setup
    const payload = samplePayload();

    // Action
    const teams = buildMicrosoftTeamsPayload(payload);

    // Assert
    const { content } = teams.attachments[0];
    expect(teams.type).toBe("message");
    expect(teams.attachments[0].contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(content.type).toBe("AdaptiveCard");
    expect(content.$schema).toBe("http://adaptivecards.io/schemas/adaptive-card.json");
    expect(content.version).toBe("1.2");
    expect(content.body[0]).toMatchObject({
      type: "TextBlock",
      weight: "Bolder",
      text: "Certificate Expiration Alert: prod-cert-expiry"
    });
    expect(content.actions).toEqual([
      { type: "Action.OpenUrl", title: "View in Infisical", url: "https://app.infisical.com/inventory" }
    ]);
  });

  test("should cap displayed items at 2 and add a +more indicator", () => {
    // Setup
    const payload = samplePayload();
    payload.items.push({ id: "cert-c", title: "extra.example.com" });

    // Action
    const { body } = card(payload);

    // Assert
    expect(body.filter((block) => block.type === "FactSet")).toHaveLength(2);
    expect(body.some((block) => block.type === "TextBlock" && block.text === "+1 more...")).toBe(true);
  });

  test("should escape Adaptive Card markdown in resource-controlled values", () => {
    // Setup
    const payload = samplePayload();
    payload.alert.name = "*urgent* [ping]";
    payload.summary = "a_b";
    payload.items[0].title = "`code`";
    payload.items[0].fields = [{ label: "Note~", value: "a\\b" }];

    // Action
    const content = card(payload);

    // Assert
    expect(content.body[0]).toMatchObject({ text: "Certificate Expiration Alert: \\*urgent\\* \\[ping\\]" });
    expect(content.body[1]).toMatchObject({ text: "a\\_b" });
    const facts = content.body.find((block) => block.type === "FactSet")?.facts ?? [];
    expect(facts).toEqual(
      expect.arrayContaining([
        { title: "Name", value: "\\`code\\`" },
        { title: "Note\\~", value: "a\\\\b" }
      ])
    );
  });

  test("should link an item's name only when the item has a url, and keep the overview button", () => {
    // Action
    const names = itemNames(payloadWithFirstItemUrl());

    // Assert
    expect(names).toEqual([`[api.prod.example.com](${CERT_A_URL})`, "web.example.com"]);
  });

  test("should still escape a linked name", () => {
    // Setup
    const payload = payloadWithFirstItemUrl();
    payload.items[0].title = "*click* [me]";

    // Action
    const names = itemNames(payload);

    // Assert
    expect(names[0]).toBe(`[\\*click\\* \\[me\\]](${CERT_A_URL})`);
  });

  test("should show the description, escaped, right after the summary", () => {
    // Action
    const { body } = card(withDescription("*bold* [x]"));

    // Assert
    expect(body[1]).toMatchObject({ type: "TextBlock", text: "2 certificates expiring within 30d" });
    expect(body[2]).toEqual({ type: "TextBlock", text: "\\*bold\\* \\[x\\]", wrap: true });
  });

  test("should add no description block when the alert has none", () => {
    // Action
    const withBlock = card(withDescription("Page the on-call.")).body;
    const without = card(samplePayload()).body;

    // Assert
    expect(without).toEqual([withBlock[0], withBlock[1], ...withBlock.slice(3)]);
  });
});

describe("MicrosoftTeamsChannelSender.send", () => {
  test("should post the Adaptive Card to the webhook URL", async () => {
    // Setup
    const { senders, microsoftTeamsWebhookClient } = buildSenders();
    const webhookUrl = "https://contoso.webhook.office.com/webhookb2/x";

    // Action
    await senders[AlertChannelType.MicrosoftTeams].send(sendInput({ config: { webhookUrl } }));

    // Assert
    expect(microsoftTeamsWebhookClient.posts).toEqual([
      { webhookUrl, payload: buildMicrosoftTeamsPayload(samplePayload()) }
    ]);
  });

  test("should throw the client's error when the delivery fails", async () => {
    // Setup
    const { senders, microsoftTeamsWebhookClient } = buildSenders();
    microsoftTeamsWebhookClient.result = { success: false, error: "Request failed with status code 400" };

    // Action
    const send = senders[AlertChannelType.MicrosoftTeams].send(
      sendInput({ config: { webhookUrl: "https://contoso.webhook.office.com/webhookb2/x" } })
    );

    // Assert
    await expect(send).rejects.toThrow("Request failed with status code 400");
  });
});

describe("MicrosoftTeamsChannelConfigSchema", () => {
  test.each([
    ["an http URL", "http://contoso.webhook.office.com/webhookb2/x", false],
    ["an uppercase HTTPS scheme", "HTTPS://contoso.webhook.office.com/webhookb2/x", true],
    ["a Power Automate workflow URL", "https://prod-00.westus.logic.azure.com/workflows/abc", true],
    ["a Teams incoming webhook URL", "https://contoso.webhook.office.com/webhookb2/x", true]
  ])("should read %s as valid: %s", (_, webhookUrl, expected) => {
    // Action
    const result = MicrosoftTeamsChannelConfigSchema.safeParse({ webhookUrl });

    // Assert
    expect(result.success).toBe(expected);
  });
});

const INCIDENT_IO_SOURCE_URL = "https://api.incident.io/v2/alert_events/http/01GW2G3V0S59R238FAHPDS1R66";
const INCIDENT_IO_OTHER_URL = "https://api.incident.io/v2/alert_events/http/01HZXK4N8Q2M7V6C5B4A3D2E1F";
const INCIDENT_IO_URL_ERROR =
  "Enter the HTTPS URL of an incident.io HTTP alert source, like https://api.incident.io/v2/alert_events/http/<source-id>";

describe("buildIncidentIoEvent", () => {
  test("should build one firing event per item, and leave the alert description out when there is none", () => {
    // Setup
    const payload = samplePayload();

    // Action
    const event = buildIncidentIoEvent(payload, payload.items[0]);

    // Assert
    expect(event).toEqual({
      title: `2 certificates expiring within 30d ${String.fromCodePoint(0x2014)} api.prod.example.com`,
      description: "api.prod.example.com (4B:3E:2F:A1)",
      deduplication_key: "alert-1:cert-a",
      status: "firing",
      source_url: "https://app.infisical.com/inventory",
      metadata: {
        Expires: "2025-11-12",
        "Days Until Expiry": "7",
        alert_name: "prod-cert-expiry",
        event: "pki.certificate.expiration"
      }
    });
  });

  test("should put the alert description ahead of the item, and link the item when it has its own url", () => {
    // Setup
    const payload = withDescription("Page the on-call.");
    payload.items[0].url = CERT_A_URL;

    // Action
    const event = buildIncidentIoEvent(payload, payload.items[0]);

    // Assert
    expect(event.description).toBe("Page the on-call.\n\napi.prod.example.com (4B:3E:2F:A1)");
    expect(event.source_url).toBe(CERT_A_URL);
  });
});

describe("IncidentIoChannelSender.send", () => {
  const config = { url: INCIDENT_IO_SOURCE_URL, token: "source-token" };

  test("should post each item with the source token as a bearer token, and not in the body", async () => {
    // Setup
    const { senders, incidentIoClient } = buildSenders();

    // Action
    const result = await senders[AlertChannelType.IncidentIo].send(sendInput({ config }));

    // Assert
    expect(result).toEqual({
      success: true,
      targetResults: [
        { targetId: "cert-a", success: true },
        { targetId: "cert-b", success: true }
      ]
    });
    expect(incidentIoClient.events).toHaveLength(2);
    expect(incidentIoClient.events[0]).toEqual({
      url: INCIDENT_IO_SOURCE_URL,
      token: "source-token",
      event: buildIncidentIoEvent(samplePayload(), samplePayload().items[0])
    });
    expect(JSON.stringify(incidentIoClient.events[0].event)).not.toContain("source-token");
  });

  test("should report a failed item and still send the rest", async () => {
    // Setup
    const { senders, incidentIoClient } = buildSenders();
    incidentIoClient.failDedupKeys.set("alert-1:cert-a", "incident.io rejected the alert");

    // Action
    const result = await senders[AlertChannelType.IncidentIo].send(sendInput({ config }));

    // Assert
    expect(incidentIoClient.events).toHaveLength(2);
    expect(result).toEqual({
      success: false,
      error: "incident.io rejected the alert",
      targetResults: [
        { targetId: "cert-a", success: false, error: "incident.io rejected the alert" },
        { targetId: "cert-b", success: true }
      ]
    });
  });
});

describe("IncidentIoChannelConfigSchema", () => {
  const message = (input: Record<string, unknown>) =>
    IncidentIoChannelConfigSchema.safeParse(input).error?.issues[0].message;

  test.each([
    ["an http URL", "http://api.incident.io/v2/alert_events/http/01GW2G3V0S59R238FAHPDS1R66"],
    ["a lookalike host", "https://api.incident.io.evil.com/v2/alert_events/http/01GW2G3V0S59R238FAHPDS1R66"],
    ["a URL without a source id", "https://api.incident.io/v2/alert_events/http/"]
  ])("should refuse %s", (_, url) => {
    // Action
    const result = message({ url, token: "source-token" });

    // Assert
    expect(result).toBe(INCIDENT_IO_URL_ERROR);
  });

  test("should ask for the token in its own field when the URL carries it", () => {
    // Action
    const result = message({ url: `${INCIDENT_IO_SOURCE_URL}?token=source-token`, token: "source-token" });

    // Assert
    expect(result).toBe(
      "Enter the alert source token in the Token field. Don't put it in the URL, because the URL is shown when the channel is read"
    );
  });

  test("should accept an incident.io HTTP alert source", () => {
    // Action
    const result = IncidentIoChannelConfigSchema.safeParse({ url: INCIDENT_IO_SOURCE_URL, token: "source-token" });

    // Assert
    expect(result.success).toBe(true);
  });

  test("should refuse a token that cannot be sent in an HTTP header", () => {
    // Action
    const result = IncidentIoChannelConfigSchema.safeParse({ url: INCIDENT_IO_SOURCE_URL, token: "tok\u{1F642}en" });

    // Assert
    expect(result.success).toBe(false);
  });

  test.each([
    ["an empty token", { url: INCIDENT_IO_SOURCE_URL, token: "" }],
    ["a missing token", { url: INCIDENT_IO_SOURCE_URL }]
  ])("should ask for the token on %s", (_, input) => {
    // Action
    const result = message(input);

    // Assert
    expect(result).toBe("Enter the alert source token");
  });
});

describe("IncidentIoChannelSender.assertStoredSecretsReusable", () => {
  const stored = { url: INCIDENT_IO_SOURCE_URL, token: "source-token" };
  const assertReusable = (incoming: Record<string, unknown>) =>
    buildSenders().senders[AlertChannelType.IncidentIo].assertStoredSecretsReusable?.(incoming, stored);

  test("should refuse to keep the saved token when the source URL changed", () => {
    // Action
    const act = () => assertReusable({ url: INCIDENT_IO_OTHER_URL });

    // Assert
    expect(act).toThrow(
      new RuleViolationError({
        message:
          "Enter the alert source token again because the incident.io URL changed. The saved token is only sent to the URL it was saved with"
      })
    );
  });

  test("should allow a changed URL when the token is entered again", () => {
    // Action
    const act = () => assertReusable({ url: INCIDENT_IO_OTHER_URL, token: "new-token" });

    // Assert
    expect(act).not.toThrow();
  });

  test("should keep the saved token when only the host case differs", () => {
    // Action
    const act = () =>
      assertReusable({ url: "https://API.incident.io/v2/alert_events/http/01GW2G3V0S59R238FAHPDS1R66" });

    // Assert
    expect(act).not.toThrow();
  });
});
