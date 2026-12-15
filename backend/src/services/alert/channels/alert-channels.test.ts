import { validateHeaderValue } from "node:http";

import { render } from "@react-email/components";
import React from "react";

import { BadRequestError } from "@app/lib/errors";
import { PRIVATE_ADDRESS_REFUSED_MESSAGE, safeRequest } from "@app/lib/validator";
import { AlertNotificationTemplate } from "@app/services/smtp/emails/AlertNotificationTemplate";

import {
  AlertChannelType,
  DIRECTED_ALERT_CHANNEL_TYPES,
  IncidentIoChannelConfigSchema,
  MicrosoftTeamsChannelConfigSchema,
  SlackChannelConfigSchema,
  TAlertPayload,
  WEBHOOK_MAX_HEADERS_LENGTH,
  WebhookAuthType,
  WebhookChannelConfigSchema
} from "../alert-channel-types";
import { sendEmailNotification } from "./alert-channel-email-fns";
import {
  assertIncidentIoUrlUnchangedForKeptToken,
  buildIncidentIoEvent,
  sendIncidentIoNotification
} from "./alert-channel-incident-io-fns";
import { buildMicrosoftTeamsPayload, sendMicrosoftTeamsNotification } from "./alert-channel-microsoft-teams-fns";
import { buildPagerDutyEvent } from "./alert-channel-pagerduty-fns";
import { ALERT_CHANNEL_REGISTRY } from "./alert-channel-registry";
import { buildSlackPayload } from "./alert-channel-slack-fns";
import {
  assertWebhookUrlUnchangedForKeptCredentials,
  buildWebhookPayload,
  sendWebhookNotification
} from "./alert-channel-webhook-fns";

// logger is `export let logger` assigned by initLogger(), which unit tests don't run, so the
// delivery-failure path (which logs) would otherwise dereference undefined. Mock it per-file.
vi.mock("@app/lib/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  initLogger: () => {}
}));

const { configState } = vi.hoisted(() => ({
  configState: { isCloud: false, ALERT_WEBHOOK_ALLOW_HTTP: false, ALERT_WEBHOOK_ALLOW_INTERNAL_IP: false }
}));

vi.mock("@app/lib/config/env", () => ({ getConfig: () => configState }));

vi.mock("@app/lib/validator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/validator")>()),
  safeRequest: { post: vi.fn(async () => ({ status: 200, data: {} })) }
}));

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

const slackAppDeps = () => ({
  kmsDataKeyService: { createCipherPairWithDataKey: vi.fn() },
  slackIntegrationDAL: { findByIdWithWorkflowIntegrationDetails: vi.fn() }
});

const baseCtx = () => ({
  channelId: "chan-1",
  payload: samplePayload(),
  deps: {
    smtpService: { sendMail: async () => undefined },
    ...slackAppDeps()
  }
});

const CERT_A_URL = "https://app.infisical.com/organizations/org-1/cert-manager/certificates/cert-a";

const payloadWithFirstItemUrl = (): TAlertPayload => {
  const payload = samplePayload();
  payload.items[0].url = CERT_A_URL;
  return payload;
};

const captureEmailSubstitutions = async (payload: TAlertPayload) => {
  let substitutions: object | undefined;
  await sendEmailNotification({
    ...baseCtx(),
    payload,
    config: {},
    recipient: { email: "user@example.com" },
    deps: {
      ...slackAppDeps(),
      smtpService: {
        sendMail: async (opts: { substitutions: object }) => {
          substitutions = opts.substitutions;
        }
      }
    }
  });
  return substitutions;
};

describe("item links", () => {
  test("email links an item's title only when the item has a url, and keeps the overview button", async () => {
    const html = await render(
      React.createElement(AlertNotificationTemplate, {
        ...(await captureEmailSubstitutions(payloadWithFirstItemUrl())),
        siteUrl: "https://app.infisical.com"
      } as React.ComponentProps<typeof AlertNotificationTemplate>)
    );
    expect(html).toContain(`href="${CERT_A_URL}"`);
    expect(html).toContain(">api.prod.example.com</a>");
    expect(html).not.toContain(">web.example.com</a>");
    expect(html).toContain('href="https://app.infisical.com/inventory"');
  });

  test("slack links an item's name only when the item has a url, and keeps the overview button", () => {
    const blocks = buildSlackPayload(payloadWithFirstItemUrl()).attachments?.[0].blocks ?? [];
    const names = blocks.flatMap((block) =>
      block.type === "section" && "fields" in block && block.fields ? [block.fields[0].text] : []
    );
    expect(names).toEqual([`*Name:*\n<${CERT_A_URL}|api.prod.example.com>`, "*Name:*\nweb.example.com"]);
    expect(JSON.stringify(blocks.find((block) => block.type === "actions"))).toContain(
      '"url":"https://app.infisical.com/inventory"'
    );
  });

  test("slack still escapes a linked name", () => {
    const payload = payloadWithFirstItemUrl();
    payload.items[0].title = "<!channel> a&b";
    const fields = buildSlackPayload(payload).attachments?.[0].blocks.find(
      (block) => block.type === "section" && "fields" in block
    );
    expect(JSON.stringify(fields)).toContain(`<${CERT_A_URL}|&lt;!channel&gt; a&amp;b>`);
  });

  test("webhook includes the url on the items that have one", () => {
    const { items } = buildWebhookPayload(payloadWithFirstItemUrl()).data;
    expect(items[0].url).toBe(CERT_A_URL);
    expect(items[1]).not.toHaveProperty("url");
  });

  test("microsoft teams links an item's name only when the item has a url, and keeps the overview button", () => {
    const card = buildMicrosoftTeamsPayload(payloadWithFirstItemUrl()).attachments[0].content;
    const names = card.body.filter((block) => block.type === "FactSet").map((block) => block.facts[0].value);
    expect(names).toEqual([`[api.prod.example.com](${CERT_A_URL})`, "web.example.com"]);
    expect(card.actions).toEqual([
      { type: "Action.OpenUrl", title: "View in Infisical", url: "https://app.infisical.com/inventory" }
    ]);
  });

  test("microsoft teams still escapes a linked name", () => {
    const payload = payloadWithFirstItemUrl();
    payload.items[0].title = "*click* [me]";
    const names = buildMicrosoftTeamsPayload(payload)
      .attachments[0].content.body.filter((block) => block.type === "FactSet")
      .map((block) => block.facts[0].value);
    expect(names[0]).toBe(`[\\*click\\* \\[me\\]](${CERT_A_URL})`);
  });
});

describe("alert description", () => {
  const withDescription = (description: string): TAlertPayload => {
    const payload = samplePayload();
    payload.alert.description = description;
    return payload;
  };

  const renderEmail = async (payload: TAlertPayload) =>
    render(
      React.createElement(AlertNotificationTemplate, {
        ...(await captureEmailSubstitutions(payload)),
        siteUrl: "https://app.infisical.com"
      } as React.ComponentProps<typeof AlertNotificationTemplate>)
    );

  test.each(["\r\n", "\n"])(
    "email shows the description below the summary, keeping %j line breaks",
    async (lineBreak) => {
      const html = await renderEmail(withDescription(`Renew it before Friday.${lineBreak}Then tell #pki-ops.`));
      expect(html).toMatch(/Renew it before Friday\.<br\s*\/?>Then tell #pki-ops\./);
      // Without it, one long URL widens the whole email past a phone screen.
      expect(html).toMatch(/overflow-wrap:anywhere[^>]*>Renew it before Friday/);

      // The summary is also the email's preview text, so the body copy is its last occurrence.
      const descriptionAt = html.indexOf("Renew it before Friday.");
      expect(html.lastIndexOf(samplePayload().summary)).toBeLessThan(descriptionAt);
      expect(descriptionAt).toBeLessThan(html.indexOf(samplePayload().items[0].title));
    }
  );

  test("email escapes markup in the description", async () => {
    const escaped = await renderEmail(withDescription("<b>x</b>"));
    expect(escaped).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(escaped).not.toContain("<b>x</b>");
  });

  test("email sends no description when the alert has none", async () => {
    const substitutions: { summary?: unknown; description?: unknown } | undefined =
      await captureEmailSubstitutions(samplePayload());
    expect(substitutions?.summary).toBe(samplePayload().summary);
    expect(substitutions?.description).toBeUndefined();
  });

  test("slack shows the description verbatim in a plain_text block right after the summary", () => {
    const blocks = buildSlackPayload(withDescription("*bold* & <x>")).attachments?.[0].blocks ?? [];
    expect(blocks[1]).toEqual({ type: "section", text: { type: "plain_text", text: "*bold* & <x>", emoji: true } });
  });

  test("slack puts the description, escaped, in the top-level text that previews and screen readers get", () => {
    const { summary } = samplePayload();
    const { text } = buildSlackPayload(withDescription("Renew it.\n<!channel> & co"));
    expect(text?.endsWith(`${summary}\nRenew it.\n&lt;!channel&gt; &amp; co`)).toBe(true);
    expect(buildSlackPayload(samplePayload()).text?.endsWith(summary)).toBe(true);
  });

  test("slack adds no block when the alert has no description", () => {
    const withBlock = buildSlackPayload(withDescription("Page the on-call.")).attachments?.[0].blocks ?? [];
    const without = buildSlackPayload(samplePayload()).attachments?.[0].blocks ?? [];
    expect(without).toEqual([withBlock[0], ...withBlock.slice(2)]);
  });

  test("webhook carries the description on data.alert, and omits the key without one", () => {
    expect(buildWebhookPayload(withDescription("Page the on-call.")).data.alert.description).toBe("Page the on-call.");
    expect(buildWebhookPayload(samplePayload()).data.alert.description).toBeUndefined();
  });

  test("pagerduty carries the description in custom_details, and omits the key without one", () => {
    const payload = withDescription("Page the on-call.");
    expect(buildPagerDutyEvent(payload, payload.items[0], "a".repeat(32)).payload.custom_details.description).toBe(
      "Page the on-call."
    );

    const plain = samplePayload();
    expect(
      buildPagerDutyEvent(plain, plain.items[0], "a".repeat(32)).payload.custom_details.description
    ).toBeUndefined();
  });

  test("microsoft teams shows the description, escaped, right after the summary", () => {
    const { body } = buildMicrosoftTeamsPayload(withDescription("*bold* [x]")).attachments[0].content;
    expect(body[1]).toMatchObject({ type: "TextBlock", text: "2 certificates expiring within 30d" });
    expect(body[2]).toEqual({ type: "TextBlock", text: "\\*bold\\* \\[x\\]", wrap: true });
  });

  test("microsoft teams adds no description block when the alert has none", () => {
    const withBlock = buildMicrosoftTeamsPayload(withDescription("Page the on-call.")).attachments[0].content.body;
    const without = buildMicrosoftTeamsPayload(samplePayload()).attachments[0].content.body;
    expect(without).toEqual([withBlock[0], withBlock[1], ...withBlock.slice(3)]);
  });
});

describe("alert channel registry", () => {
  test("exposes every channel with correct directed flags", () => {
    expect(ALERT_CHANNEL_REGISTRY[AlertChannelType.EMAIL].directed).toBe(true);
    expect(ALERT_CHANNEL_REGISTRY[AlertChannelType.SLACK].directed).toBe(false);
    expect(ALERT_CHANNEL_REGISTRY[AlertChannelType.SLACK_APP].directed).toBe(false);
    expect(ALERT_CHANNEL_REGISTRY[AlertChannelType.WEBHOOK].directed).toBe(false);
    expect(ALERT_CHANNEL_REGISTRY[AlertChannelType.PAGERDUTY].directed).toBe(false);
    expect(ALERT_CHANNEL_REGISTRY[AlertChannelType.INCIDENT_IO].directed).toBe(false);
    expect(ALERT_CHANNEL_REGISTRY[AlertChannelType.INCIDENT_IO].secretFields).toEqual(["token"]);
    expect(ALERT_CHANNEL_REGISTRY[AlertChannelType.MICROSOFT_TEAMS].directed).toBe(false);
  });

  test("each entry is keyed by its own type", () => {
    Object.entries(ALERT_CHANNEL_REGISTRY).forEach(([key, def]) => {
      expect(def.type).toBe(key);
    });
  });

  // The DALs read the constant instead of the registry (which would drag the send implementations
  // into the data layer), so it has to track the registry's directed flags.
  test("DIRECTED_ALERT_CHANNEL_TYPES matches the registry's directed flags", () => {
    const fromRegistry = Object.values(ALERT_CHANNEL_REGISTRY)
      .filter((def) => def.directed)
      .map((def) => def.type);

    expect([...DIRECTED_ALERT_CHANNEL_TYPES].sort()).toEqual(fromRegistry.sort());
  });
});

describe("buildWebhookPayload", () => {
  test("wraps the payload in a CloudEvents 1.0 envelope", () => {
    const wh = buildWebhookPayload(samplePayload());
    expect(wh.specversion).toBe("1.0");
    expect(wh.type).toBe("com.infisical.pki.certificate.expiration");
    expect(wh.subject).toBe("pki.certificate.expiration");
    expect(wh.source).toBe("/projects/proj-1/alerts/alert-1");
    expect(wh.data.metadata.totalItems).toBe(2);
    expect(wh.data.items).toHaveLength(2);
    expect(wh.data.alert.condition).toBe("30d");
  });

  test("carries each item's typed resource for receivers that act on it", () => {
    const payload = samplePayload();
    payload.items[0].resource = { serialNumber: "abc", notAfter: "2026-10-04T23:59:00.000Z" };
    expect(buildWebhookPayload(payload).data.items[0].resource).toEqual({
      serialNumber: "abc",
      notAfter: "2026-10-04T23:59:00.000Z"
    });
  });

  test("prefers the provider's source and exposes the alert's resource id", () => {
    const payload = samplePayload();
    payload.webhookSource = "/applications/app-1/alerts/alert-1";
    payload.alert.resourceId = "app-1";
    const wh = buildWebhookPayload(payload);
    expect(wh.source).toBe("/applications/app-1/alerts/alert-1");
    expect(wh.data.alert.resourceId).toBe("app-1");
    expect(buildWebhookPayload(samplePayload()).data.alert).not.toHaveProperty("resourceId");
  });

  test("uses an org-less source when there is no project", () => {
    const payload = samplePayload();
    payload.alert.projectId = undefined;
    expect(buildWebhookPayload(payload).source).toBe("/alerts/alert-1");
  });
});

describe("buildSlackPayload", () => {
  test("builds a header, a colored attachment, and a view button", () => {
    const slack = buildSlackPayload(samplePayload());
    expect(slack.blocks[0].type).toBe("header");
    expect(slack.attachments?.[0].color).toBe("#f0b429"); // warning
    const hasButton = slack.attachments?.[0].blocks.some((b) => b.type === "actions");
    expect(hasButton).toBe(true);
  });

  test("caps displayed items at 2 and adds a +more indicator", () => {
    const payload = samplePayload();
    payload.items.push({ id: "cert-c", title: "extra.example.com" });
    const slack = buildSlackPayload(payload);
    const contextBlock = slack.attachments?.[0].blocks.find((b) => b.type === "context");
    expect(contextBlock).toBeDefined();
  });

  test("escapes Slack control characters in resource-controlled values", () => {
    const payload = samplePayload();
    payload.alert.name = "<!channel> ping";
    payload.items[0].title = "<https://evil.com|View in Infisical>";
    payload.items[0].fields = [{ label: "Note", value: "a & b < c > d" }];

    const slack = buildSlackPayload(payload);
    // Everything mrkdwn-interpreted: the notification fallback + the attachment blocks.
    const mrkdwn = JSON.stringify({ text: slack.text, attachments: slack.attachments });

    expect(mrkdwn).not.toContain("<!channel>");
    expect(mrkdwn).not.toContain("<https://evil.com|");
    expect(mrkdwn).toContain("&lt;!channel&gt;");
    expect(mrkdwn).toContain("a &amp; b &lt; c &gt; d");
    // The plain_text header does not parse markup, so it keeps the raw value.
    const headerBlock = slack.blocks[0];
    expect(headerBlock.type).toBe("header");
    if (headerBlock.type === "header") {
      expect(headerBlock.text.text).toContain("<!channel> ping");
    }
  });
});

describe("buildMicrosoftTeamsPayload", () => {
  const card = (payload: TAlertPayload) => buildMicrosoftTeamsPayload(payload).attachments[0].content;

  test("builds an Adaptive Card envelope with a view button", () => {
    const payload = samplePayload();
    const teams = buildMicrosoftTeamsPayload(payload);
    const content = card(payload);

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

  test("caps displayed items at 2 and adds a +more indicator", () => {
    const payload = samplePayload();
    payload.items.push({ id: "cert-c", title: "extra.example.com" });
    const { body } = card(payload);
    expect(body.filter((block) => block.type === "FactSet")).toHaveLength(2);
    expect(body.some((block) => block.type === "TextBlock" && block.text === "+1 more...")).toBe(true);
  });

  test("escapes Adaptive Card markdown in resource-controlled values", () => {
    const payload = samplePayload();
    payload.alert.name = "*urgent* [ping]";
    payload.summary = "a_b";
    payload.items[0].title = "`code`";
    payload.items[0].fields = [{ label: "Note~", value: "a\\b" }];

    const content = card(payload);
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
});

describe("buildPagerDutyEvent", () => {
  test("uses a per-target dedup key so each target is its own incident", () => {
    const payload = samplePayload();
    const first = buildPagerDutyEvent(payload, payload.items[0], "a".repeat(32));
    const second = buildPagerDutyEvent(payload, payload.items[1], "a".repeat(32));

    expect(first.dedup_key).toBe("alert-1:cert-a");
    expect(second.dedup_key).toBe("alert-1:cert-b");
    expect(first.dedup_key).not.toBe(second.dedup_key);
  });

  test("carries provider severity and the target's own fields", () => {
    const payload = samplePayload();
    const pd = buildPagerDutyEvent(payload, payload.items[0], "a".repeat(32));

    expect(pd.routing_key).toBe("a".repeat(32));
    expect(pd.payload.severity).toBe("warning");
    expect(pd.payload.custom_details.title).toBe("api.prod.example.com");
    expect(pd.payload.custom_details.identifier).toBe("4B:3E:2F:A1");
    expect(pd.payload.custom_details.fields.Expires).toBe("2025-11-12");
  });

  test("uses the target's own summary and severity when the provider sets them", () => {
    const payload = samplePayload();
    const item = {
      ...payload.items[1],
      summary: "Certificate 'web.example.com' expires on November 10, 2025",
      severity: "info" as const
    };
    const pd = buildPagerDutyEvent(payload, item, "a".repeat(32));

    expect(pd.payload.summary).toBe("Certificate 'web.example.com' expires on November 10, 2025");
    expect(pd.payload.severity).toBe("info");
  });

  test("falls back to the alert summary and severity for targets without their own", () => {
    const payload = samplePayload();
    const pd = buildPagerDutyEvent(payload, payload.items[0], "a".repeat(32));

    expect(pd.payload.summary).toBe("2 certificates expiring within 30d — api.prod.example.com");
    expect(pd.payload.severity).toBe("warning");
  });
});

describe("WebhookChannelConfigSchema headers", () => {
  const withHeaders = (headers: unknown) =>
    WebhookChannelConfigSchema.safeParse({ url: "https://example.com/hook", headers });

  test("rejects the headers Infisical sets itself", () => {
    const result = withHeaders([{ key: "Content-Type", value: "text/plain" }]);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toBe("Header 'Content-Type' is set by Infisical and cannot be overridden");
    ["X-Infisical-Signature", "Content-Length", "Transfer-Encoding", "Connection", "Host"].forEach((key) => {
      expect(withHeaders([{ key, value: "x" }]).success).toBe(false);
    });
  });

  test("sends people to Authentication for the Authorization header", () => {
    const result = withHeaders([{ key: "authorization", value: "Bearer abc" }]);
    expect(result.error?.issues[0].message).toBe("Use Authentication to set the 'Authorization' header");
  });

  test("rejects duplicate names regardless of case", () => {
    const result = withHeaders([
      { key: "X-Env", value: "a" },
      { key: "x-env", value: "b" }
    ]);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toBe("Header names must be unique");
  });

  test("rejects names that are not HTTP tokens", () => {
    expect(withHeaders([{ key: "X Bad", value: "a" }]).success).toBe(false);
  });

  test("accepts exactly the header values Node can send", () => {
    const values = [
      "Bearer abc123",
      "a\tb",
      "café",
      "a\u00a0b",
      "a\r\nX-Injected: b",
      "a\u0000b",
      "a\u001bb",
      "a\u007fb",
      "10€",
      "привет",
      "ok👍",
      "abc\u200bdef"
    ];
    values.forEach((value) => {
      let sendable = true;
      try {
        validateHeaderValue("X-Test", value);
      } catch {
        sendable = false;
      }
      expect(withHeaders([{ key: "X-Test", value }]).success).toBe(sendable);
    });
  });

  test("names the header whose value can't be sent", () => {
    const result = withHeaders([{ key: "X-Env", value: "prod\u200b" }]);
    expect(result.error?.issues[0].message).toBe(
      "The value for header 'X-Env' has a character that can't be sent in an HTTP header, such as an emoji, a control character, or an invisible space. Re-enter the value"
    );
  });
});

describe("WebhookChannelConfigSchema authentication", () => {
  const parse = (config: Record<string, unknown>) =>
    WebhookChannelConfigSchema.safeParse({ url: "https://example.com/hook", ...config });

  test("requires the fields of the chosen type", () => {
    expect(parse({ authType: WebhookAuthType.BEARER }).error?.issues[0].message).toBe(
      "Enter a token for bearer authentication"
    );
    expect(parse({ authType: WebhookAuthType.BASIC, basicUsername: "ops" }).error?.issues[0].message).toBe(
      "Enter a password for basic authentication"
    );
    expect(parse({ authType: WebhookAuthType.HEADER, authHeaderValue: "k" }).error?.issues[0].message).toBe(
      "Enter a header name for API key authentication"
    );
  });

  test("drops the fields of authentication types that are not in use", () => {
    const result = parse({
      authType: WebhookAuthType.BASIC,
      basicUsername: "ops",
      basicPassword: "pw",
      authCredentials: "stale-token"
    });
    expect(result.data).toEqual({
      url: "https://example.com/hook",
      authType: WebhookAuthType.BASIC,
      basicUsername: "ops",
      basicPassword: "pw"
    });
    expect(parse({ authCredentials: "stale-token" }).data).toEqual({ url: "https://example.com/hook" });
  });

  test("rejects a basic auth username with a colon", () => {
    expect(
      parse({ authType: WebhookAuthType.BASIC, basicUsername: "a:b", basicPassword: "pw" }).error?.issues[0].message
    ).toBe("The username cannot contain ':'");
  });

  test("rejects a custom header that repeats the API key header", () => {
    const result = parse({
      authType: WebhookAuthType.HEADER,
      authHeaderName: "X-API-Key",
      authHeaderValue: "k",
      headers: [{ key: "x-api-key", value: "other" }]
    });
    expect(result.error?.issues[0].message).toBe("Header 'X-API-Key' is already set by Authentication");
  });

  test("counts authentication toward the combined header length", () => {
    const authCredentials = "a".repeat(WEBHOOK_MAX_HEADERS_LENGTH - "X-Env".length - "prod".length);
    expect(
      parse({ authType: WebhookAuthType.BEARER, authCredentials, headers: [{ key: "X-Env", value: "prod" }] }).success
    ).toBe(true);

    const result = parse({
      authType: WebhookAuthType.BEARER,
      authCredentials: `${authCredentials}a`,
      headers: [{ key: "X-Env", value: "prod" }]
    });
    expect(result.error?.issues[0].message).toBe(
      `Authentication and custom headers can add up to at most ${WEBHOOK_MAX_HEADERS_LENGTH} characters`
    );
  });
});

describe("assertWebhookUrlUnchangedForKeptCredentials", () => {
  const stored = {
    url: "https://api.example.com/sources/abc",
    authType: WebhookAuthType.BEARER,
    authCredentials: "abc"
  };

  test("refuses to keep saved credentials when the URL changed, even on the same host", () => {
    expect(() =>
      assertWebhookUrlUnchangedForKeptCredentials(
        { url: "https://api.example.com/sources/attacker", authType: WebhookAuthType.BEARER },
        stored
      )
    ).toThrow(
      "Enter the authentication credentials again because the webhook URL changed. Saved credentials are only sent to the URL they were saved with"
    );
  });

  test("allows a changed URL when the credentials are entered again", () => {
    expect(() =>
      assertWebhookUrlUnchangedForKeptCredentials(
        { url: "https://other.example.com/hook", authType: WebhookAuthType.BEARER, authCredentials: "new" },
        stored
      )
    ).not.toThrow();
  });

  test("keeps saved credentials when only the host case differs", () => {
    expect(() =>
      assertWebhookUrlUnchangedForKeptCredentials(
        { url: "https://API.example.com/sources/abc", authType: WebhookAuthType.BEARER },
        stored
      )
    ).not.toThrow();
  });

  test("keeps the signing secret on a URL change, since it is never sent", () => {
    expect(() =>
      assertWebhookUrlUnchangedForKeptCredentials(
        { url: "https://other.example.com/hook" },
        { url: "https://example.com/hook", signingSecret: "s3cr3t" }
      )
    ).not.toThrow();
  });
});

describe("sendWebhookNotification", () => {
  const send = async (config: Record<string, unknown>) => {
    const post = vi.mocked(safeRequest.post);
    post.mockClear();
    await sendWebhookNotification({ ...baseCtx(), config: { url: "https://example.com/hook", ...config } });
    expect(post).toHaveBeenCalledTimes(1);
    return post.mock.calls[0];
  };

  test("sends the custom headers next to the ones Infisical sets", async () => {
    const [url, , options] = await send({ signingSecret: "s3cr3t", headers: [{ key: "X-Env", value: "prod" }] });
    expect(url).toBe("https://example.com/hook");
    expect(options?.headers).toMatchObject({ "X-Env": "prod", "Content-Type": "application/json" });
    expect(options?.headers?.["x-infisical-signature"]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
  });

  test("sends each authentication type", async () => {
    const [, , bearer] = await send({ authType: WebhookAuthType.BEARER, authCredentials: "abc" });
    expect(bearer?.headers).toMatchObject({ Authorization: "Bearer abc" });

    const [, , basic] = await send({ authType: WebhookAuthType.BASIC, basicUsername: "ops", basicPassword: "pw" });
    expect(basic?.headers).toMatchObject({ Authorization: `Basic ${Buffer.from("ops:pw").toString("base64")}` });

    const [, , header] = await send({
      authType: WebhookAuthType.HEADER,
      authHeaderName: "X-API-Key",
      authHeaderValue: "k"
    });
    expect(header?.headers).toMatchObject({ "X-API-Key": "k" });
  });
});

describe("webhook alert self-hosting flags", () => {
  beforeEach(() => {
    configState.isCloud = false;
    configState.ALERT_WEBHOOK_ALLOW_HTTP = false;
    configState.ALERT_WEBHOOK_ALLOW_INTERNAL_IP = false;
  });

  const schemeError = (url: string) =>
    WebhookChannelConfigSchema.safeParse({ url }).error?.issues.map((issue) => issue.message);

  test("refuses HTTP by default and names the flag on self-hosted", () => {
    expect(schemeError("http://example.com/hook")).toEqual([expect.stringContaining("'ALERT_WEBHOOK_ALLOW_HTTP'")]);
  });

  test("refuses HTTP on Cloud without mentioning environment variables", () => {
    configState.isCloud = true;
    expect(schemeError("http://example.com/hook")).toEqual(["Webhook URL must use HTTPS."]);
  });

  test("accepts HTTP with ALERT_WEBHOOK_ALLOW_HTTP, but no other scheme", () => {
    configState.ALERT_WEBHOOK_ALLOW_HTTP = true;
    expect(WebhookChannelConfigSchema.safeParse({ url: "http://example.com/hook" }).success).toBe(true);
    expect(WebhookChannelConfigSchema.safeParse({ url: "ftp://example.com/hook" }).success).toBe(false);
  });

  test("leaves Slack and Microsoft Teams strict with both flags on", () => {
    configState.ALERT_WEBHOOK_ALLOW_HTTP = true;
    configState.ALERT_WEBHOOK_ALLOW_INTERNAL_IP = true;
    expect(SlackChannelConfigSchema.safeParse({ webhookUrl: "http://hooks.slack.com/services/T/B/x" }).success).toBe(
      false
    );
    expect(
      MicrosoftTeamsChannelConfigSchema.safeParse({
        webhookUrl: "http://contoso.webhook.office.com/webhookb2/x"
      }).success
    ).toBe(false);
  });

  test("passes ALERT_WEBHOOK_ALLOW_INTERNAL_IP to the request", async () => {
    const post = vi.mocked(safeRequest.post);
    post.mockClear();
    configState.ALERT_WEBHOOK_ALLOW_INTERNAL_IP = true;
    await sendWebhookNotification({ ...baseCtx(), config: { url: "https://example.com/hook" } });
    expect(post.mock.calls[0][2]).toMatchObject({ allowPrivateIps: true });
  });

  test("names ALERT_WEBHOOK_ALLOW_INTERNAL_IP when a private address is refused on self-hosted", async () => {
    vi.mocked(safeRequest.post).mockRejectedValueOnce(
      new BadRequestError({ message: PRIVATE_ADDRESS_REFUSED_MESSAGE })
    );
    await expect(
      sendWebhookNotification({ ...baseCtx(), config: { url: "https://internal.example/hook" } })
    ).rejects.toThrow(/'ALERT_WEBHOOK_ALLOW_INTERNAL_IP'/);
  });

  test("does not mention environment variables for a refused private address on Cloud", async () => {
    configState.isCloud = true;
    vi.mocked(safeRequest.post).mockRejectedValueOnce(
      new BadRequestError({ message: PRIVATE_ADDRESS_REFUSED_MESSAGE })
    );
    await expect(
      sendWebhookNotification({ ...baseCtx(), config: { url: "https://internal.example/hook" } })
    ).rejects.toThrow("Webhook URL points to a private or local address, which is not allowed.");
  });

  test("fails a stored HTTP channel readably once the HTTP flag is off", async () => {
    const post = vi.mocked(safeRequest.post);
    post.mockClear();
    const result = sendWebhookNotification({ ...baseCtx(), config: { url: "http://example.com/hook" } });
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow(/^Webhook URL must use HTTPS\. If you are self-hosting/);
    expect(post).not.toHaveBeenCalled();
  });
});

describe("sendMicrosoftTeamsNotification", () => {
  test("posts the Adaptive Card to the webhook URL", async () => {
    const post = vi.mocked(safeRequest.post);
    post.mockClear();
    const webhookUrl = "https://contoso.webhook.office.com/webhookb2/x";
    await sendMicrosoftTeamsNotification({ ...baseCtx(), config: { webhookUrl } });

    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, options] = post.mock.calls[0];
    expect(url).toBe(webhookUrl);
    expect(body).toEqual(buildMicrosoftTeamsPayload(samplePayload()));
    expect(options).toMatchObject({ headers: { "Content-Type": "application/json" } });
    expect(options).not.toHaveProperty("allowPrivateIps");
  });
});

describe("MicrosoftTeamsChannelConfigSchema", () => {
  test("rejects non-https", () => {
    expect(
      MicrosoftTeamsChannelConfigSchema.safeParse({
        webhookUrl: "http://contoso.webhook.office.com/webhookb2/x"
      }).success
    ).toBe(false);
  });

  test("accepts an uppercase HTTPS scheme", () => {
    expect(
      MicrosoftTeamsChannelConfigSchema.safeParse({
        webhookUrl: "HTTPS://contoso.webhook.office.com/webhookb2/x"
      }).success
    ).toBe(true);
  });

  test("accepts an https URL from any host", () => {
    expect(
      MicrosoftTeamsChannelConfigSchema.safeParse({
        webhookUrl: "https://prod-00.westus.logic.azure.com/workflows/abc"
      }).success
    ).toBe(true);
    expect(
      MicrosoftTeamsChannelConfigSchema.safeParse({
        webhookUrl: "https://contoso.webhook.office.com/webhookb2/x"
      }).success
    ).toBe(true);
  });
});

describe("SlackChannelConfigSchema webhook allowlist", () => {
  test("rejects a lookalike host", () => {
    expect(SlackChannelConfigSchema.safeParse({ webhookUrl: "https://hooks.slack.com.evil.com/x" }).success).toBe(
      false
    );
  });

  test("rejects non-https", () => {
    expect(SlackChannelConfigSchema.safeParse({ webhookUrl: "http://hooks.slack.com/x" }).success).toBe(false);
  });

  test("accepts a valid hooks.slack.com https URL", () => {
    expect(SlackChannelConfigSchema.safeParse({ webhookUrl: "https://hooks.slack.com/services/T/B/x" }).success).toBe(
      true
    );
  });
});

describe("sendEmailNotification (directed)", () => {
  test("delivers to the per-call recipient's address", async () => {
    let sentTo: string[] | undefined;
    const ctx = {
      ...baseCtx(),
      config: {},
      recipient: { userId: "u1", email: "user@example.com" },
      deps: {
        ...baseCtx().deps,
        smtpService: {
          sendMail: async (opts: { recipients: string[] }) => {
            sentTo = opts.recipients;
          }
        }
      }
    };
    const result = await sendEmailNotification(ctx);
    expect(result.success).toBe(true);
    expect(sentTo).toEqual(["user@example.com"]);
  });

  test("delivers to a raw EMAIL-address recipient (no user id)", async () => {
    let sentTo: string[] | undefined;
    const ctx = {
      ...baseCtx(),
      config: {},
      recipient: { email: "external@example.com" },
      deps: {
        ...baseCtx().deps,
        smtpService: {
          sendMail: async (opts: { recipients: string[] }) => {
            sentTo = opts.recipients;
          }
        }
      }
    };
    const result = await sendEmailNotification(ctx);
    expect(result.success).toBe(true);
    expect(sentTo).toEqual(["external@example.com"]);
  });

  test("lists at most 50 items and counts the rest so a large run renders quickly", async () => {
    let substitutions: { items: unknown[]; remainingCount: number } | undefined;
    const payload = samplePayload();
    payload.items = Array.from({ length: 120 }, (_, index) => ({
      id: `cert-${index}`,
      title: `cert-${index}.example.com`
    }));
    const ctx = {
      ...baseCtx(),
      payload,
      config: {},
      recipient: { email: "user@example.com" },
      deps: {
        ...slackAppDeps(),
        smtpService: {
          sendMail: async (opts: { substitutions: object }) => {
            substitutions = opts.substitutions as { items: unknown[]; remainingCount: number };
          }
        }
      }
    };

    await sendEmailNotification(ctx);

    expect(substitutions?.items).toHaveLength(50);
    expect(substitutions?.remainingCount).toBe(70);
  });

  test("shows every item and no remainder when the run is small", async () => {
    let substitutions: { items: unknown[]; remainingCount: number } | undefined;
    const ctx = {
      ...baseCtx(),
      config: {},
      recipient: { email: "user@example.com" },
      deps: {
        ...slackAppDeps(),
        smtpService: {
          sendMail: async (opts: { substitutions: object }) => {
            substitutions = opts.substitutions as { items: unknown[]; remainingCount: number };
          }
        }
      }
    };

    await sendEmailNotification(ctx);

    expect(substitutions?.items).toHaveLength(2);
    expect(substitutions?.remainingCount).toBe(0);
  });

  test("fails when there is no recipient", async () => {
    const result = await sendEmailNotification({ ...baseCtx(), config: {} });
    expect(result.success).toBe(false);
  });

  // SMTP submission has no idempotency key, so a retry across an ambiguous failure would deliver the
  // same alert twice. The send is attempted once and the failure is surfaced instead, matching every
  // other email path on the platform; the engine records it so the next run retries the target.
  test("attempts a failing send once and reports the error rather than retrying", async () => {
    let attempts = 0;
    const ctx = {
      ...baseCtx(),
      config: {},
      recipient: { email: "user@example.com" },
      deps: {
        ...baseCtx().deps,
        smtpService: {
          sendMail: async () => {
            attempts += 1;
            throw new Error("connection timeout");
          }
        }
      }
    };

    const result = await sendEmailNotification(ctx);

    expect(attempts).toBe(1);
    expect(result.success).toBe(false);
    expect(result.error).toBe("connection timeout");
  });
});

const INCIDENT_IO_SOURCE_URL = "https://api.incident.io/v2/alert_events/http/01GW2G3V0S59R238FAHPDS1R66";
const INCIDENT_IO_OTHER_URL = "https://api.incident.io/v2/alert_events/http/01HZXK4N8Q2M7V6C5B4A3D2E1F";

describe("incident.io channel", () => {
  const sourceConfig = { url: INCIDENT_IO_SOURCE_URL, token: "source-token" };

  test("builds one firing event per item, and leaves the alert description out when there is none", () => {
    const payload = samplePayload();
    const event = buildIncidentIoEvent(payload, payload.items[0]);

    expect(event).toEqual({
      title: "2 certificates expiring within 30d — api.prod.example.com",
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
    expect(event.description).not.toContain("Page the on-call.");
  });

  test("puts the alert description ahead of the item, and links the item when it has its own url", () => {
    const payload = samplePayload();
    payload.alert.description = "Page the on-call.";
    payload.items[0].url = CERT_A_URL;

    const event = buildIncidentIoEvent(payload, payload.items[0]);
    expect(event.description).toBe("Page the on-call.\n\napi.prod.example.com (4B:3E:2F:A1)");
    expect(event.source_url).toBe(CERT_A_URL);
  });

  test("posts each item with the source token as a bearer header, and not in the body", async () => {
    const post = vi.mocked(safeRequest.post);
    post.mockClear();

    const result = await sendIncidentIoNotification({ ...baseCtx(), config: sourceConfig });

    expect(result).toEqual({
      success: true,
      targetResults: [
        { targetId: "cert-a", success: true },
        { targetId: "cert-b", success: true }
      ]
    });
    expect(post).toHaveBeenCalledTimes(2);
    const [url, body, options] = post.mock.calls[0];
    expect(url).toBe(INCIDENT_IO_SOURCE_URL);
    expect(body).toEqual(buildIncidentIoEvent(samplePayload(), samplePayload().items[0]));
    expect(options?.headers).toMatchObject({
      Authorization: "Bearer source-token",
      "Content-Type": "application/json"
    });
    expect(JSON.stringify(body)).not.toContain("source-token");
  });

  test("reports a failed item and still sends the rest", async () => {
    const post = vi.mocked(safeRequest.post);
    post.mockClear();
    post.mockRejectedValueOnce(new Error("incident.io rejected the alert"));

    const result = await sendIncidentIoNotification({ ...baseCtx(), config: sourceConfig });

    expect(post).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(false);
    expect(result.targetResults).toEqual([
      { targetId: "cert-a", success: false, error: "incident.io rejected the alert" },
      { targetId: "cert-b", success: true }
    ]);
  });

  test("refuses a source URL that is not an incident.io HTTP alert source", () => {
    const message = (url: string) =>
      IncidentIoChannelConfigSchema.safeParse({ url, token: "source-token" }).error?.issues[0].message;

    expect(message("http://api.incident.io/v2/alert_events/http/01GW2G3V0S59R238FAHPDS1R66")).toBe(
      "Enter the HTTPS URL of an incident.io HTTP alert source, like https://api.incident.io/v2/alert_events/http/<source-id>"
    );
    expect(message("https://api.incident.io.evil.com/v2/alert_events/http/01GW2G3V0S59R238FAHPDS1R66")).toBe(
      "Enter the HTTPS URL of an incident.io HTTP alert source, like https://api.incident.io/v2/alert_events/http/<source-id>"
    );
    expect(message("https://api.incident.io/v2/alert_events/http/")).toBe(
      "Enter the HTTPS URL of an incident.io HTTP alert source, like https://api.incident.io/v2/alert_events/http/<source-id>"
    );
    expect(message(`${INCIDENT_IO_SOURCE_URL}?token=source-token`)).toBe(
      "Enter the alert source token in the Token field. Don't put it in the URL, because the URL is shown when the channel is read"
    );
    expect(IncidentIoChannelConfigSchema.safeParse(sourceConfig).success).toBe(true);
  });

  test("refuses a token that cannot be sent in an HTTP header", () => {
    expect(IncidentIoChannelConfigSchema.safeParse({ url: INCIDENT_IO_SOURCE_URL, token: "tok🙂en" }).success).toBe(
      false
    );
    expect(
      IncidentIoChannelConfigSchema.safeParse({ url: INCIDENT_IO_SOURCE_URL, token: "" }).error?.issues[0].message
    ).toBe("Enter the alert source token");
  });

  test("asks for the token when the config leaves it out", () => {
    expect(IncidentIoChannelConfigSchema.safeParse({ url: INCIDENT_IO_SOURCE_URL }).error?.issues[0].message).toBe(
      "Enter the alert source token"
    );
  });

  test("refuses to keep the saved token when the source URL changed", () => {
    expect(() => assertIncidentIoUrlUnchangedForKeptToken({ url: INCIDENT_IO_OTHER_URL }, sourceConfig)).toThrow(
      "Enter the alert source token again because the incident.io URL changed. The saved token is only sent to the URL it was saved with"
    );
    expect(() =>
      assertIncidentIoUrlUnchangedForKeptToken({ url: INCIDENT_IO_OTHER_URL, token: "new-token" }, sourceConfig)
    ).not.toThrow();
    expect(() =>
      assertIncidentIoUrlUnchangedForKeptToken(
        { url: "https://API.incident.io/v2/alert_events/http/01GW2G3V0S59R238FAHPDS1R66" },
        sourceConfig
      )
    ).not.toThrow();
  });
});
