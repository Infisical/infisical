import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";
import { z } from "zod";

import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";
import type { TSlackPayload } from "@app/lib/slack/slack-webhook";

import { Alert } from "../../models/alert";
import { AlertChannel } from "../../models/alert-channel";
import { TChannelRecipientRecord } from "../../models/channel-recipients";
import { AlertChannelType, AlertPermissionAction, AlertPrincipalType, AlertTriggerType } from "../../models/enums";
import { projectsAwaitingDeletion } from "../../testing/alert-services-fixture";
import { FakeAlertChannelCiphers } from "../../testing/fake-alert-channel-ciphers";
import { FakeIncidentIoClient } from "../../testing/fake-incident-io-client";
import { FakeMicrosoftTeamsWebhookClient } from "../../testing/fake-microsoft-teams-webhook-client";
import { FakePagerDutyClient } from "../../testing/fake-pagerduty-client";
import { FakeSlackWebhookClient } from "../../testing/fake-slack-webhook-client";
import { FakeWebhookClient } from "../../testing/fake-webhook-client";
import { InMemoryAlertSlackMessageStore } from "../../testing/in-memory-alert-slack-message-store";
import { buildAlertChannelSenders } from "../channels/senders";
import {
  TAlertChannelTestCooldownCache,
  TAlertPermissionInput,
  TAlertRecipient,
  TAlertRecipientScope,
  TResourceAlertProvider
} from "../dependencies";
import { AlertChannelTestService, TTestAlertChannelInput } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const RESOURCE_TYPE = "test.resource";
const ORG_ID = randomUUID();
const PROJECT_ID = randomUUID();
const SITE_URL = "https://app.infisical.com";
const SLACK_URL = "https://hooks.slack.com/services/T/B/x";
const STORED_SLACK_URL = "https://hooks.slack.com/services/T/B/stored";

const owningAlert = (overrides: Partial<Parameters<typeof Alert.restore>[0]> = {}) =>
  Alert.restore({
    id: randomUUID(),
    orgId: ORG_ID,
    projectId: null,
    resourceType: RESOURCE_TYPE,
    resourceId: "resource-1",
    eventType: "test.resource.expiration",
    triggerType: AlertTriggerType.Scheduled,
    name: "owning",
    description: "Rotate the key before Friday.",
    condition: {},
    enabled: true,
    createdByActorId: null,
    createdByActorType: "user",
    channelIds: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides
  });

const savedChannel = (overrides: Partial<Parameters<typeof AlertChannel.restore>[0]> & { config?: object } = {}) => {
  const { config = { webhookUrl: STORED_SLACK_URL }, ...record } = overrides;
  return AlertChannel.restore({
    id: randomUUID(),
    orgId: ORG_ID,
    projectId: null,
    name: "saved",
    channelType: AlertChannelType.Slack,
    encryptedConfig: FakeAlertChannelCiphers.encode(config),
    workflowIntegrationId: null,
    enabled: true,
    createdByActorId: null,
    createdByActorType: "user",
    recipients: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...record
  });
};

class FakeCooldown implements TAlertChannelTestCooldownCache {
  readonly claimed = new Set<string>();

  async claim({ orgId, actorId, channelType }: { orgId: string; actorId: string; channelType: string }) {
    const key = `${orgId}:${actorId}:${channelType}`;
    if (this.claimed.has(key)) return { claimed: false as const, retryAfterSeconds: 60 };
    this.claimed.add(key);
    return { claimed: true as const };
  }
}

const setup = (providerOverrides: Partial<TResourceAlertProvider> = {}) => {
  const permissionChecks: TAlertPermissionInput[] = [];
  const provider: TResourceAlertProvider = {
    resourceType: RESOURCE_TYPE,
    events: [
      { key: "test.resource.expiration", triggerType: AlertTriggerType.Scheduled, conditionSchema: z.object({}) }
    ],
    findScheduledTargets: async () => [],
    buildViewUrl: async () => `${SITE_URL}/x`,
    buildPayload: () => {
      throw new Error("a test send never builds a real payload");
    },
    targetId: () => "t",
    assertPermission: async (input) => {
      permissionChecks.push(input);
    },
    assertResourceInScope: async () => {},
    ...providerOverrides
  };
  const registry = {
    require: (resourceType: string) => {
      if (resourceType !== RESOURCE_TYPE) {
        throw new RuleViolationError({
          message: `No alert provider is registered for resource type '${resourceType}'`
        });
      }
      return provider;
    }
  };

  const alerts = new Map<string, Alert>();
  const owners = new Map<string, Alert[]>();
  const alertStore = {
    // Stands in for a lagging replica: a saved alert is only visible on the primary.
    findById: async (id: string, options?: TReadOptions) =>
      options?.readFrom === ReadFrom.Primary ? (alerts.get(id) ?? null) : null,
    listByChannelId: async (channelId: string) => owners.get(channelId) ?? []
  };
  const channels = new Map<string, AlertChannel>();
  const alertChannelStore = { findById: async (id: string) => channels.get(id) ?? null };
  const deletedProjects = new Set<string>();
  const projectsService = projectsAwaitingDeletion(deletedProjects);

  const mailer = new FakeMailer();
  const slackWebhookClient = new FakeSlackWebhookClient();
  const webhookClient = new FakeWebhookClient();
  const senders = buildAlertChannelSenders({
    mailer,
    slackWebhookClient,
    microsoftTeamsWebhookClient: new FakeMicrosoftTeamsWebhookClient(),
    webhookClient,
    pagerDutyClient: new FakePagerDutyClient(),
    incidentIoClient: new FakeIncidentIoClient(),
    chatDeliveryService: new FakeChatDeliveryService(),
    workflowIntegrationService: new FakeWorkflowIntegrationService(),
    ciphers: new FakeAlertChannelCiphers(),
    alertSlackMessageStore: new InMemoryAlertSlackMessageStore(() => null),
    allowHttpWebhooks: false,
    isCloud: false
  });

  const validatedRecipients: { orgId: string; scope: TAlertRecipientScope; recipients: unknown[] }[] = [];
  const configChecks: { channelType: string; config: unknown; existingConfig?: unknown }[] = [];
  let groupingRefusal: Error | null = null;
  const groupingChecks: { channelType: string; config: Record<string, unknown>; recipients: unknown[] }[] = [];
  const alertChannelService = {
    validateRecipients: async (orgId: string, scope: TAlertRecipientScope, recipients: TChannelRecipientRecord[]) => {
      validatedRecipients.push({ orgId, scope, recipients });
      return undefined as never;
    },
    assertActorMayUseConfig: async (input: {
      channelType: string;
      config: Record<string, unknown>;
      existingConfig?: Record<string, unknown>;
    }) => {
      configChecks.push({
        channelType: input.channelType,
        config: input.config,
        ...(input.existingConfig ? { existingConfig: input.existingConfig } : {})
      });
    },
    assertActorMayGroupRecipients: async (input: {
      channelType: string;
      config: Record<string, unknown>;
      recipients: unknown[];
    }) => {
      groupingChecks.push({ channelType: input.channelType, config: input.config, recipients: input.recipients });
      if (groupingRefusal) throw groupingRefusal;
    }
  };

  let resolvedRecipients: TAlertRecipient[] = [];
  const alertRecipientService = {
    resolveMany: async (rowsByChannel: Map<string, TChannelRecipientRecord[]>) =>
      new Map([...rowsByChannel.keys()].map((channelId) => [channelId, resolvedRecipients]))
  };

  const cooldown = new FakeCooldown();
  const service = new AlertChannelTestService(
    registry,
    alertStore,
    alertChannelStore,
    projectsService,
    senders,
    new FakeAlertChannelCiphers(),
    alertChannelService,
    alertRecipientService,
    cooldown,
    SITE_URL
  );

  return {
    service,
    permissionChecks,
    configChecks,
    validatedRecipients,
    cooldown,
    mailer,
    slackWebhookClient,
    webhookClient,
    deletedProjects,
    addAlert: (alert: Alert) => alerts.set(alert.id, alert),
    addChannel: (channel: AlertChannel, channelOwners: Alert[]) => {
      channels.set(channel.id, channel);
      owners.set(channel.id, channelOwners);
    },
    resolveTo: (recipients: TAlertRecipient[]) => {
      resolvedRecipients = recipients;
    },
    refuseGrouping: (error: Error) => {
      groupingRefusal = error;
    },
    groupingChecks
  };
};

const actor = actorContext({ principal: userPrincipal(), org: actorOrg({ id: ORG_ID }) });

const slackTest = (overrides: Partial<TTestAlertChannelInput> = {}): TTestAlertChannelInput => ({
  actor,
  resourceType: RESOURCE_TYPE,
  channelType: AlertChannelType.Slack,
  config: { webhookUrl: SLACK_URL },
  ...overrides
});

const emailTest = (overrides: Partial<TTestAlertChannelInput> = {}): TTestAlertChannelInput => ({
  actor,
  resourceType: RESOURCE_TYPE,
  channelType: AlertChannelType.Email,
  recipients: [{ principalType: AlertPrincipalType.User, principalId: randomUUID() }],
  ...overrides
});

const recipients = (count: number): TAlertRecipient[] =>
  Array.from({ length: count }, (_, index) => ({ userId: `u${index}`, email: `user${index}@example.com` }));

describe("AlertChannelTestService.testChannel", () => {
  test("should send generic sample data at info severity through the supplied config", async () => {
    // Setup
    const { service, slackWebhookClient, configChecks } = setup();

    // Action
    const result = await service.testChannel(slackTest());

    // Assert
    expect(result).toEqual({ success: true, deliveredTo: 1, projectId: null, resourceName: null, channelName: null });
    expect(configChecks).toEqual([{ channelType: AlertChannelType.Slack, config: { webhookUrl: SLACK_URL } }]);
    const [post] = slackWebhookClient.posts;
    expect(post.webhookUrl).toBe(SLACK_URL);
    // A test must never page an on-call rotation at the severity a real firing would carry.
    const payload = post.payload as TSlackPayload;
    expect(payload.attachments?.[0].color).toBe("#1f6feb");
    expect(payload.text).toContain("This is a test notification from Infisical");
    expect(JSON.stringify(payload.attachments)).toContain(`"url":"${SITE_URL}"`);
  });

  test("should use the provider's webhook source and the caller's alert id only for a provider that has one", async () => {
    // Setup
    const withSource = setup({
      getWebhookSource: ({ alertId, resourceId }) => `/resources/${resourceId}/alerts/${alertId}`
    });
    const withoutSource = setup();
    const alert = owningAlert();
    withSource.addAlert(alert);
    withoutSource.addAlert(alert);
    const input = {
      channelType: AlertChannelType.Webhook,
      config: { url: "https://example.com/hook" },
      resourceId: "resource-1",
      alertId: alert.id
    };

    // Action
    await withSource.service.testChannel(slackTest(input));
    await withoutSource.service.testChannel(slackTest(input));

    // Assert
    const sourced = JSON.parse(withSource.webhookClient.requests[0].body) as {
      source: string;
      data: { alert: Record<string, unknown> };
    };
    const unsourced = JSON.parse(withoutSource.webhookClient.requests[0].body) as typeof sourced;
    expect(sourced.source).toBe(`/resources/resource-1/alerts/${alert.id}`);
    expect(sourced.data.alert).toMatchObject({ id: alert.id, resourceId: "resource-1" });
    expect(unsourced.source).toMatch(/^\/alerts\/[0-9a-f-]{36}$/);
    expect(unsourced.data.alert.id).not.toBe(alert.id);
    expect(unsourced.data.alert).not.toHaveProperty("resourceId");
  });

  test("should return the name of the resource the test was sent for", async () => {
    // Setup
    const lookups: { orgId: string; resourceIds: string[] }[] = [];
    const { service } = setup({
      getResourceNames: async (input) => {
        lookups.push(input);
        return new Map([["resource-1", "Payments API"]]);
      }
    });

    // Action
    const result = await service.testChannel(slackTest({ resourceId: "resource-1" }));

    // Assert
    expect(lookups).toEqual([{ orgId: ORG_ID, resourceIds: ["resource-1"] }]);
    expect(result.resourceName).toBe("Payments API");
  });

  test("should send nothing when the resource name lookup fails", async () => {
    // Setup
    const { service, slackWebhookClient } = setup({
      getResourceNames: async () => {
        throw new Error("lookup failed");
      }
    });

    // Action
    const result = service.testChannel(slackTest({ resourceId: "resource-1" }));

    // Assert
    await expect(result).rejects.toThrow("lookup failed");
    expect(slackWebhookClient.posts).toHaveLength(0);
  });

  test("should show a trimmed description the caller sends, and none when it is blank", async () => {
    // Setup
    const descriptions = [" Page the on-call. ", "  ", undefined];
    const sent = await Promise.all(
      descriptions.map(async (description) => {
        const { service, slackWebhookClient } = setup({ sendsAlertDescription: true });
        await service.testChannel(slackTest({ description }));
        return slackWebhookClient.posts[0].payload.text;
      })
    );

    // Assert
    expect(sent[0]).toMatch(/\nPage the on-call\.$/);
    expect(sent[1]).toMatch(/look$/);
    expect(sent[2]).toMatch(/look$/);
  });

  test("should use a saved alert's description when the caller sends none, and not when the caller cleared it", async () => {
    // Setup
    const alert = owningAlert();
    const send = async (description?: string) => {
      const { service, addAlert, slackWebhookClient } = setup({ sendsAlertDescription: true });
      addAlert(alert);
      await service.testChannel(slackTest({ resourceId: "resource-1", alertId: alert.id, description }));
      return slackWebhookClient.posts[0].payload.text;
    };

    // Action
    const sent = [await send(), await send("Page the on-call."), await send("")];

    // Assert
    expect(sent[0]).toMatch(/\nRotate the key before Friday\.$/);
    expect(sent[1]).toMatch(/\nPage the on-call\.$/);
    expect(sent[2]).toMatch(/look$/);
  });

  test("should leave the description out when the provider doesn't send it, whether passed or saved", async () => {
    // Setup
    const { service, addAlert, slackWebhookClient } = setup();
    const alert = owningAlert();
    addAlert(alert);

    // Action
    await service.testChannel(slackTest({ description: "Page the on-call." }));
    await service.testChannel(
      slackTest({
        channelType: AlertChannelType.Slack,
        resourceId: "resource-1",
        alertId: alert.id,
        actor: actorContext({ principal: userPrincipal(), org: actorOrg({ id: ORG_ID }) })
      })
    );

    // Assert
    expect(slackWebhookClient.posts.map((post) => post.payload.text)).toEqual([
      expect.stringMatching(/look$/),
      expect.stringMatching(/look$/)
    ]);
  });

  test("should resolve the project from the resource when projectId is omitted", async () => {
    // Setup
    const { service, permissionChecks } = setup({ resolveProjectId: async () => PROJECT_ID });

    // Action
    const result = await service.testChannel(slackTest({ resourceId: "resource-1" }));

    // Assert
    expect(permissionChecks[0].projectId).toBe(PROJECT_ID);
    expect(result.projectId).toBe(PROJECT_ID);
  });

  test("should apply the provider's plan gate to a new channel config", async () => {
    // Setup
    const { service } = setup({
      assertChannelTypesAllowed: async ({ channelTypes }) => {
        throw new RuleViolationError({ message: `plan does not include ${channelTypes[0]}` });
      }
    });

    // Action
    const result = service.testChannel(slackTest());

    // Assert
    await expect(result).rejects.toThrow("plan does not include slack");
  });

  test("should check Edit instead of Create when testing from an existing alert", async () => {
    // Setup
    const { service, addAlert, permissionChecks } = setup();
    const alert = owningAlert();
    addAlert(alert);

    // Action
    await service.testChannel(slackTest({ resourceId: "resource-1", alertId: alert.id }));

    // Assert
    expect(permissionChecks.map((check) => check.action)).toEqual([AlertPermissionAction.Edit]);
  });

  test("should check Create for a test outside a saved alert", async () => {
    // Setup
    const { service, permissionChecks } = setup();

    // Action
    await service.testChannel(slackTest());

    // Assert
    expect(permissionChecks.map((check) => check.action)).toEqual([AlertPermissionAction.Create]);
  });

  test("should propagate the provider's permission decision", async () => {
    // Setup
    const { service, slackWebhookClient } = setup({
      assertPermission: async () => {
        throw new PermissionDeniedError({ message: "forbidden" });
      }
    });

    // Action
    const result = service.testChannel(slackTest());

    // Assert
    await expect(result).rejects.toThrow("forbidden");
    expect(slackWebhookClient.posts).toHaveLength(0);
  });

  test("should refuse an alert id from another resource, one that does not exist, or one in a deleted project", async () => {
    // Setup
    const { service, addAlert, deletedProjects } = setup();
    const alert = owningAlert();
    const projectAlert = owningAlert({ projectId: PROJECT_ID });
    addAlert(alert);
    addAlert(projectAlert);
    deletedProjects.add(PROJECT_ID);
    const missing = randomUUID();

    // Action
    const otherResource = service.testChannel(slackTest({ resourceId: "another-resource", alertId: alert.id }));
    const unknown = service.testChannel(slackTest({ resourceId: "resource-1", alertId: missing }));
    const deleted = service.testChannel(
      slackTest({ resourceId: "resource-1", projectId: PROJECT_ID, alertId: projectAlert.id })
    );

    // Assert
    await expect(otherResource).rejects.toThrow(
      new EntityNotFoundError({ message: `Alert with ID '${alert.id}' was not found in this scope` })
    );
    await expect(unknown).rejects.toThrow(`Alert with ID '${missing}' was not found in this scope`);
    await expect(deleted).rejects.toThrow(`Alert with ID '${projectAlert.id}' was not found in this scope`);
  });

  test("should refuse an alert from another org", async () => {
    // Setup
    const { service, addAlert } = setup();
    const alert = owningAlert({ orgId: randomUUID() });
    addAlert(alert);

    // Action
    const result = service.testChannel(slackTest({ resourceId: "resource-1", alertId: alert.id }));

    // Assert
    await expect(result).rejects.toThrow(`Alert with ID '${alert.id}' was not found in this scope`);
  });

  test("should refuse a resource type with no registered provider", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.testChannel(slackTest({ resourceType: "unknown.resource" }));

    // Assert
    await expect(result).rejects.toThrow(/No alert provider is registered/);
  });

  test("should name the config's problems before spending the cooldown", async () => {
    // Setup
    const { service, cooldown } = setup();

    // Action
    const result = service.testChannel(slackTest({ config: { webhookUrl: "https://example.com/not-slack" } }));

    // Assert
    await expect(result).rejects.toThrow(/^Invalid slack channel config/);
    expect(cooldown.claimed.size).toBe(0);
  });

  test("should hold a second test of the same channel type for the cooldown window without throwing", async () => {
    // Setup
    const { service, slackWebhookClient } = setup();
    await service.testChannel(slackTest());

    // Action
    const result = await service.testChannel(slackTest());

    // Assert
    expect(result).toEqual({
      rateLimited: { retryAfterSeconds: 60 },
      success: false,
      projectId: null,
      resourceName: null,
      channelName: null
    });
    expect(slackWebhookClient.posts).toHaveLength(1);
  });

  test("should leave other channel types testable while one is cooling down", async () => {
    // Setup
    const { service, resolveTo } = setup();
    resolveTo(recipients(1));
    await service.testChannel(slackTest());

    // Action
    const result = await service.testChannel(emailTest());

    // Assert
    expect(result).toEqual({ success: true, deliveredTo: 1, projectId: null, resourceName: null, channelName: null });
  });

  test("should report a delivery failure instead of throwing, cut to 300 characters", async () => {
    // Setup
    const { service, slackWebhookClient } = setup();
    slackWebhookClient.result = { success: false, error: `connect ECONNREFUSED ${"x".repeat(400)}` };

    // Action
    const result = await service.testChannel(slackTest());

    // Assert
    expect(result).toEqual({
      success: false,
      error: `connect ECONNREFUSED ${"x".repeat(279)}`,
      projectId: null,
      resourceName: null,
      channelName: null
    });
  });

  test("should report unresolvable recipients without spending the cooldown", async () => {
    // Setup
    const { service, cooldown } = setup();

    // Action
    const result = await service.testChannel(emailTest());

    // Assert
    expect(result).toEqual({
      success: false,
      error: "No email recipients could be resolved in this scope",
      projectId: null,
      resourceName: null,
      channelName: null
    });
    expect(cooldown.claimed.size).toBe(0);
  });

  test("should explain that a test can't reach approvers, who are known only once a request needs them", async () => {
    // Setup
    const { service } = setup({ findApprovers: async () => ({ userIds: [], groupIds: [] }) });

    // Action
    const result = await service.testChannel(
      emailTest({
        projectId: PROJECT_ID,
        recipients: [{ principalType: AlertPrincipalType.Approvers, principalId: PROJECT_ID }]
      })
    );

    // Assert
    expect(result).toMatchObject({
      success: false,
      error:
        "A test can't reach All approvers, since approvers are known only once a request needs them. Add a user or email address to test this channel."
    });
  });

  test("should send to at most 10 recipients and count the deliveries", async () => {
    // Setup
    const { service, resolveTo, mailer } = setup();
    resolveTo(recipients(12));

    // Action
    const result = await service.testChannel(emailTest());

    // Assert
    expect(result).toMatchObject({ success: true, deliveredTo: 10 });
    expect(mailer.sent).toHaveLength(10);
  });

  test("should send one message to every recipient when the channel sends one email to all", async () => {
    // Setup
    const { service, resolveTo, mailer } = setup({ allowsOneEmailToAllRecipients: true });
    resolveTo(recipients(3));

    // Action
    const result = await service.testChannel(emailTest({ config: { sendOneEmailToAllRecipients: true } }));

    // Assert
    expect(result).toMatchObject({ success: true, deliveredTo: 3 });
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0].recipients).toHaveLength(3);
  });

  test("should refuse one email to all recipients for a provider that doesn't allow it, before sending", async () => {
    // Setup
    const { service, resolveTo, mailer } = setup();
    resolveTo(recipients(2));

    // Action
    const result = service.testChannel(emailTest({ config: { sendOneEmailToAllRecipients: true } }));

    // Assert
    await expect(result).rejects.toThrow("This alert type sends a separate email to each recipient");
    expect(mailer.sent).toHaveLength(0);
  });

  test("should send nothing when the caller may not group these recipients", async () => {
    // Setup
    const { service, resolveTo, mailer, refuseGrouping, groupingChecks } = setup({
      allowsOneEmailToAllRecipients: true
    });
    resolveTo(recipients(2));
    refuseGrouping(new Error("You are not allowed to read on member"));
    const input = emailTest({ config: { sendOneEmailToAllRecipients: true } });

    // Action
    const result = service.testChannel(input);

    // Assert
    await expect(result).rejects.toThrow("You are not allowed to read on member");
    expect(groupingChecks).toEqual([
      {
        channelType: AlertChannelType.Email,
        config: { sendOneEmailToAllRecipients: true },
        recipients: input.recipients
      }
    ]);
    expect(mailer.sent).toHaveLength(0);
  });

  test("should warn when the mail server refused some of the recipients", async () => {
    // Setup
    const { service, resolveTo, mailer } = setup({ allowsOneEmailToAllRecipients: true });
    const [kept, refused, alsoKept] = recipients(3);
    resolveTo([kept, refused, alsoKept]);
    mailer.rejectedAddresses = [refused.email];

    // Action
    const result = await service.testChannel(emailTest({ config: { sendOneEmailToAllRecipients: true } }));

    // Assert
    expect(result).toMatchObject({
      success: true,
      deliveredTo: 2,
      error: "1 of 3 recipients didn't receive the test"
    });
  });

  test("should count only the refused recipient when each gets a separate email", async () => {
    // Setup
    const { service, resolveTo, mailer } = setup();
    const [kept, refused, alsoKept] = recipients(3);
    resolveTo([kept, refused, alsoKept]);
    mailer.rejectedAddresses = [refused.email];

    // Action
    const result = await service.testChannel(emailTest());

    // Assert
    expect(result).toMatchObject({
      success: true,
      deliveredTo: 2,
      error: "1 of 3 recipients didn't receive the test"
    });
    expect(mailer.sent.map((mail) => mail.recipients)).toEqual([[kept.email], [alsoKept.email]]);
  });

  test("should report the first error when no recipient received the test", async () => {
    // Setup
    const { service, resolveTo, mailer } = setup();
    resolveTo(recipients(2));
    mailer.failWith = new Error("smtp down");

    // Action
    const result = await service.testChannel(emailTest());

    // Assert
    expect(result).toMatchObject({ success: false, error: "smtp down" });
  });

  test("should check only the recipient types when the alert type takes no email addresses", async () => {
    // Setup
    const { service, resolveTo, validatedRecipients } = setup();
    resolveTo(recipients(1));

    // Action
    const accepted = await service.testChannel(emailTest());
    const refused = service.testChannel(
      emailTest({
        actor: actorContext({ principal: userPrincipal(), org: actorOrg({ id: ORG_ID }) }),
        recipients: [{ principalType: AlertPrincipalType.Email, principalId: "ops@example.com" }]
      })
    );

    // Assert
    expect(accepted.success).toBe(true);
    expect(validatedRecipients).toEqual([]);
    await expect(refused).rejects.toThrow("This alert type doesn't accept email address recipients");
  });

  test("should validate the recipients in the provider's scope when it takes email addresses", async () => {
    // Setup
    const { service, resolveTo, validatedRecipients } = setup({
      recipientPolicy: { allowEmailAddresses: true, atOrgScope: true }
    });
    resolveTo(recipients(1));
    const rows = [{ principalType: AlertPrincipalType.Email, principalId: "ops@example.com" }];

    // Action
    await service.testChannel(emailTest({ projectId: PROJECT_ID, recipients: rows }));

    // Assert
    expect(validatedRecipients).toEqual([
      {
        orgId: ORG_ID,
        scope: { projectId: null, allowEmailAddresses: true, allowProjectAdmins: false, allowApprovers: false },
        recipients: rows
      }
    ]);
  });

  describe("with a saved channel", () => {
    test("should fall back to the stored secret when the config omits it", async () => {
      // Setup
      const { service, addChannel, slackWebhookClient, configChecks } = setup();
      const channel = savedChannel();
      addChannel(channel, [owningAlert()]);

      // Action
      const result = await service.testChannel(slackTest({ channelId: channel.id, config: {} }));

      // Assert
      expect(result.success).toBe(true);
      expect(result.channelName).toBe(channel.name);
      expect(slackWebhookClient.posts[0].webhookUrl).toBe(STORED_SLACK_URL);
      expect(configChecks).toEqual([
        {
          channelType: AlertChannelType.Slack,
          config: { webhookUrl: STORED_SLACK_URL },
          existingConfig: { webhookUrl: STORED_SLACK_URL }
        }
      ]);
    });

    test("should not apply the plan gate to a channel already saved", async () => {
      // Setup
      const { service, addChannel } = setup({
        assertChannelTypesAllowed: async () => {
          throw new RuleViolationError({ message: "plan does not include slack" });
        }
      });
      const channel = savedChannel();
      addChannel(channel, [owningAlert()]);

      // Action
      const result = await service.testChannel(slackTest({ channelId: channel.id, config: {} }));

      // Assert
      expect(result.success).toBe(true);
    });

    test("should not send saved webhook credentials to a different URL", async () => {
      // Setup
      const { service, addChannel, webhookClient } = setup();
      const channel = savedChannel({
        channelType: AlertChannelType.Webhook,
        config: { url: "https://example.com/hook", authType: "bearer", authCredentials: "abc" }
      });
      addChannel(channel, [owningAlert()]);

      // Action
      const result = service.testChannel(
        slackTest({
          channelId: channel.id,
          channelType: AlertChannelType.Webhook,
          config: { url: "https://attacker.example.net/hook", authType: "bearer" }
        })
      );

      // Assert
      await expect(result).rejects.toThrow(
        "Enter the authentication credentials again because the webhook URL changed"
      );
      expect(webhookClient.requests).toHaveLength(0);
    });

    test("should refuse a channel from another organization or project", async () => {
      // Setup
      const { service, addChannel } = setup();
      const foreign = savedChannel({ orgId: randomUUID() });
      const projectChannel = savedChannel({ projectId: PROJECT_ID });
      addChannel(foreign, [owningAlert()]);
      addChannel(projectChannel, [owningAlert()]);

      // Action
      const otherOrg = service.testChannel(slackTest({ channelId: foreign.id, config: {} }));
      const otherProject = service.testChannel(slackTest({ channelId: projectChannel.id, config: {} }));

      // Assert
      await expect(otherOrg).rejects.toThrow(`Channel with ID '${foreign.id}' was not found in this scope`);
      await expect(otherProject).rejects.toThrow(`Channel with ID '${projectChannel.id}' was not found in this scope`);
    });

    test("should refuse a channel of another type", async () => {
      // Setup
      const { service, addChannel } = setup();
      const channel = savedChannel();
      addChannel(channel, [owningAlert()]);

      // Action
      const result = service.testChannel(
        slackTest({ channelId: channel.id, channelType: AlertChannelType.Webhook, config: {} })
      );

      // Assert
      await expect(result).rejects.toThrow(`Channel '${channel.id}' is a slack channel, not webhook`);
    });

    test("should refuse a channel no alert owns, or one owned by another org's alert", async () => {
      // Setup
      const { service, addChannel } = setup();
      const orphan = savedChannel();
      const shared = savedChannel();
      addChannel(orphan, []);
      addChannel(shared, [owningAlert({ orgId: randomUUID() })]);

      // Action
      const orphaned = service.testChannel(slackTest({ channelId: orphan.id, config: {} }));
      const foreignOwner = service.testChannel(slackTest({ channelId: shared.id, config: {} }));

      // Assert
      await expect(orphaned).rejects.toThrow(/not found in this scope/);
      await expect(foreignOwner).rejects.toThrow(/not found in this scope/);
    });

    test("should authorize against the alert that owns the channel, not the requested resource", async () => {
      // Setup
      const owner = owningAlert();
      const { service, addChannel, permissionChecks } = setup({
        assertPermission: async (input) => {
          permissionChecks.push(input);
          if (input.resourceId === owner.resourceId) throw new PermissionDeniedError({ message: "forbidden" });
        }
      });
      const channel = savedChannel();
      addChannel(channel, [owner]);

      // Action
      const result = service.testChannel(
        slackTest({ resourceId: "resource-the-caller-owns", channelId: channel.id, config: {} })
      );

      // Assert
      await expect(result).rejects.toThrow("forbidden");
      expect(permissionChecks).toContainEqual(
        expect.objectContaining({ action: AlertPermissionAction.Edit, resourceId: owner.resourceId })
      );
    });
  });
});
