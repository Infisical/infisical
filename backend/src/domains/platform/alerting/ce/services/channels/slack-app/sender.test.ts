import { describe, expect, test, vi } from "vitest";

import {
  ChatPostFailure,
  WorkflowIntegration,
  WorkflowIntegrationProvider
} from "@app/domains/platform/workflow-integrations/ce/module";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";
import {
  microsoftTeamsIntegration,
  slackIntegration
} from "@app/domains/platform/workflow-integrations/ce/testing/workflow-integration-fixture";
import { TSlackPayload } from "@app/lib/slack/slack-webhook";

import { FakeAlertChannelCiphers } from "../../../testing/fake-alert-channel-ciphers";
import { InMemoryAlertSlackMessageStore } from "../../../testing/in-memory-alert-slack-message-store";
import { TAlertPayload, TChannelSendInput } from "../../dependencies";
import { SlackAppChannelSender } from "./sender";
import { SlackAppChannelConfigSchema, SlackMessageUpdateResult, updateSlackAppMessage } from "./slack-app-messages";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const ORG_ID = "6f1f6f9e-4a4b-4a4b-8a8a-1f1f1f1f1f1f";
const INTEGRATION_ID = "0b9a9d3e-1c1c-4c4c-9d9d-2e2e2e2e2e2e";

const payload = (): TAlertPayload => ({
  alert: {
    id: "alert-1",
    name: "prod-cert-expiry",
    orgId: ORG_ID,
    resourceType: "cert-manager",
    viewUrl: "https://app.infisical.com/alerts"
  },
  eventKey: "cert-manager.certificate.expiry",
  eventLabel: "Expiry",
  webhookType: "com.infisical.cert-manager.certificate.expiry",
  resourceKind: "Certificate",
  resourceOwnerKind: "Certificate Manager",
  severity: "warning",
  summary: "1 certificate expiring within 30d",
  items: [{ id: "cert-a", title: "api.example.com" }]
});

const config = {
  workflowIntegrationId: INTEGRATION_ID,
  channels: [
    { id: "C0123ABCD", name: "team-payments" },
    { id: "C0456EFGH", name: "security" }
  ]
};

const withId = (integration: WorkflowIntegration) =>
  WorkflowIntegration.restore({ ...integration.toJSON(), id: INTEGRATION_ID });

const buildSender = (integration: WorkflowIntegration | null = withId(slackIntegration({ orgId: ORG_ID }))) => {
  const workflowIntegrationService = new FakeWorkflowIntegrationService();
  if (integration) workflowIntegrationService.add(integration);
  const chatDeliveryService = new FakeChatDeliveryService();
  if (!integration) chatDeliveryService.markMissing(INTEGRATION_ID);
  const ciphers = new FakeAlertChannelCiphers();
  const alertSlackMessageStore = new InMemoryAlertSlackMessageStore(() => null);
  const sender = new SlackAppChannelSender(
    chatDeliveryService,
    workflowIntegrationService,
    ciphers,
    alertSlackMessageStore
  );
  return { sender, chatDeliveryService, ciphers, alertSlackMessageStore };
};

const sendInput = (overrides: Partial<TAlertPayload> = {}): TChannelSendInput => ({
  channel: { id: "chan-1", orgId: ORG_ID, projectId: null, alertId: "alert-1" },
  config,
  payload: { ...payload(), ...overrides }
});

const storedMessages = (store: InMemoryAlertSlackMessageStore) =>
  store.listByTargets({ orgId: ORG_ID, resourceType: "cert-manager", targetIds: ["cert-a"] });

describe("SlackAppChannelConfigSchema", () => {
  test("should accept an integration with channels", () => {
    // Action
    const result = SlackAppChannelConfigSchema.safeParse(config);

    // Assert
    expect(result.success).toBe(true);
  });

  test("should require at least one channel", () => {
    // Action
    const result = SlackAppChannelConfigSchema.safeParse({ ...config, channels: [] });

    // Assert
    expect(result.success).toBe(false);
  });

  test("should reject the same channel twice", () => {
    // Action
    const result = SlackAppChannelConfigSchema.safeParse({
      ...config,
      channels: [config.channels[0], config.channels[0]]
    });

    // Assert
    expect(result.success).toBe(false);
  });

  test("should reject a user or DM ID so a channel can't message a person", () => {
    // Action
    const results = ["U0123ABCD", "D0123ABCD"].map(
      (id) => SlackAppChannelConfigSchema.safeParse({ ...config, channels: [{ id, name: "x" }] }).success
    );

    // Assert
    expect(results).toEqual([false, false]);
  });

  test("should reject a channel ID that isn't a Slack ID", () => {
    // Action
    const result = SlackAppChannelConfigSchema.safeParse({
      ...config,
      channels: [{ id: "<!channel>", name: "general" }]
    });

    // Assert
    expect(result.success).toBe(false);
  });
});

describe("SlackAppChannelSender.assertConfigInScope", () => {
  test("should accept an integration from the alert's org", async () => {
    // Setup
    const { sender } = buildSender();

    // Action
    const result = sender.assertConfigInScope({ orgId: ORG_ID, config });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should reject an integration from another org", async () => {
    // Setup
    const { sender } = buildSender(withId(slackIntegration({ orgId: "other-org" })));

    // Action
    const result = sender.assertConfigInScope({ orgId: ORG_ID, config });

    // Assert
    await expect(result).rejects.toThrow(
      `Slack integration with ID '${INTEGRATION_ID}' was not found in this organization`
    );
  });

  test("should reject a Microsoft Teams integration", async () => {
    // Setup
    const { sender } = buildSender(withId(microsoftTeamsIntegration({ orgId: ORG_ID })));

    // Action
    const result = sender.assertConfigInScope({ orgId: ORG_ID, config });

    // Assert
    await expect(result).rejects.toThrow(/not found in this organization/);
  });
});

describe("SlackAppChannelSender.send", () => {
  test("should post the alert to every selected channel", async () => {
    // Setup
    const { sender, chatDeliveryService } = buildSender();

    // Action
    const result = await sender.send(sendInput());

    // Assert
    expect(result).toEqual({ success: true });
    expect(chatDeliveryService.posts).toHaveLength(1);
    expect(chatDeliveryService.posts[0].channelIds).toEqual(["C0123ABCD", "C0456EFGH"]);
    expect(JSON.stringify(chatDeliveryService.posts[0].message)).toContain("prod-cert-expiry");
  });

  test("should post the alert's description as plain text", async () => {
    // Setup
    const { sender, chatDeliveryService } = buildSender();

    // Action
    await sender.send(sendInput({ alert: { ...payload().alert, description: "Page the on-call." } }));

    // Assert
    const record = chatDeliveryService.posts[0].message.toJSON();
    const slack = (record.provider === WorkflowIntegrationProvider.Slack ? record.slack : null) as TSlackPayload | null;
    expect(slack?.attachments?.[0].blocks).toContainEqual({
      type: "section",
      text: { type: "plain_text", text: "Page the on-call.", emoji: true }
    });
  });

  test("should bound the Slack client's retries and timeout", async () => {
    // Setup
    const { sender, chatDeliveryService } = buildSender();

    // Action
    await sender.send(sendInput());

    // Assert
    expect(chatDeliveryService.posts[0].limits).toEqual({ timeoutMs: 7000, retries: 2 });
  });

  test("should fail with a readable error when the integration was deleted", async () => {
    // Setup
    const { sender, chatDeliveryService } = buildSender(null);

    // Action
    const result = await sender.send(sendInput());

    // Assert
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no longer exists/);
    expect(chatDeliveryService.posts).toHaveLength(0);
  });

  test("should tell the user to add the app when it isn't in the channel", async () => {
    // Setup
    const { sender, chatDeliveryService } = buildSender();
    chatDeliveryService
      .refuse("C0123ABCD", { failure: ChatPostFailure.NotInChannel })
      .refuse("C0456EFGH", { failure: ChatPostFailure.NotInChannel });

    // Action
    const result = await sender.send(sendInput());

    // Assert
    expect(result.success).toBe(false);
    expect(result.error).toContain("The Infisical app isn't in #team-payments");
  });

  test("should point at reconnecting when the token was revoked", async () => {
    // Setup
    const { sender, chatDeliveryService } = buildSender();
    chatDeliveryService
      .refuse("C0123ABCD", { failure: ChatPostFailure.AuthRejected, providerError: "token_revoked" })
      .refuse("C0456EFGH", { failure: ChatPostFailure.AuthRejected, providerError: "token_revoked" });

    // Action
    const result = await sender.send(sendInput());

    // Assert
    expect(result.error).toContain("Reconnect the Slack integration");
  });

  test("should count a run as delivered when one channel received it, and report the other", async () => {
    // Setup
    const { sender, chatDeliveryService } = buildSender();
    chatDeliveryService.refuse("C0123ABCD", { failure: ChatPostFailure.Archived });

    // Action
    const result = await sender.send(sendInput());

    // Assert
    expect(result).toEqual({ success: true, error: "#team-payments is archived." });
  });

  test("should report a revoked token once, not once per channel", async () => {
    // Setup
    const { sender, chatDeliveryService } = buildSender();
    chatDeliveryService
      .refuse("C0123ABCD", { failure: ChatPostFailure.AuthRejected })
      .refuse("C0456EFGH", { failure: ChatPostFailure.AuthRejected });

    // Action
    const result = await sender.send(sendInput());

    // Assert
    expect(result.error?.match(/Reconnect/g)).toHaveLength(1);
  });

  test("should name a rate limit and an unreachable Slack", async () => {
    // Setup
    const { sender, chatDeliveryService } = buildSender();
    chatDeliveryService
      .refuse("C0123ABCD", { failure: ChatPostFailure.RateLimited })
      .refuse("C0456EFGH", { failure: ChatPostFailure.Unreachable });

    // Action
    const result = await sender.send(sendInput());

    // Assert
    expect(result.error).toContain("Slack rate limited the message to #team-payments");
    expect(result.error).toContain("Could not reach Slack to post to #security");
  });

  test("should quote Slack's own code for an error it has no wording for, with a generic fallback without one", async () => {
    // Setup
    const { sender, chatDeliveryService } = buildSender();
    chatDeliveryService
      .refuse("C0123ABCD", { failure: ChatPostFailure.Other, providerError: "restricted_action" })
      .refuse("C0456EFGH", { failure: ChatPostFailure.Other });

    // Action
    const result = await sender.send(sendInput());

    // Assert
    expect(result.error).toBe(
      "Slack refused the message to #team-payments (restricted_action). Failed to post to #security."
    );
  });
});

describe("SlackAppChannelSender.send message tracking", () => {
  test("should store each posted message, encrypted with the org's key, so a later event can update it", async () => {
    // Setup
    const { sender, ciphers, alertSlackMessageStore } = buildSender();

    // Action
    const result = await sender.send(sendInput({ resolvableTargetId: "cert-a" }));

    // Assert
    expect(result).toEqual({ success: true });
    const stored = await storedMessages(alertSlackMessageStore);
    expect(stored.map(({ message }) => message.slackChannelId)).toEqual(["C0123ABCD", "C0456EFGH"]);
    expect(stored[0].message).toMatchObject({
      orgId: ORG_ID,
      alertId: "alert-1",
      alertChannelId: "chan-1",
      workflowIntegrationId: INTEGRATION_ID,
      messageTs: expect.stringMatching(/^\d+\.\d+$/) as unknown,
      resourceType: "cert-manager",
      targetId: "cert-a"
    });
    expect(JSON.parse(stored[0].message.encryptedMessage.toString())).toMatchObject({
      text: expect.stringContaining("prod-cert-expiry") as unknown
    });
    expect(ciphers.requested).toEqual([{ orgId: ORG_ID }]);
  });

  test("should store only the channels the message reached", async () => {
    // Setup
    const { sender, chatDeliveryService, alertSlackMessageStore } = buildSender();
    chatDeliveryService.refuse("C0456EFGH", { failure: ChatPostFailure.Archived });

    // Action
    await sender.send(sendInput({ resolvableTargetId: "cert-a" }));

    // Assert
    const stored = await storedMessages(alertSlackMessageStore);
    expect(stored.map(({ message }) => message.slackChannelId)).toEqual(["C0123ABCD"]);
  });

  test("should store nothing when the payload has no resolvable target", async () => {
    // Setup
    const { sender, ciphers, alertSlackMessageStore } = buildSender();

    // Action
    await sender.send(sendInput());

    // Assert
    expect(await storedMessages(alertSlackMessageStore)).toEqual([]);
    expect(ciphers.requested).toEqual([]);
  });

  test("should still report delivery when storing the message fails, so a retry doesn't post it twice", async () => {
    // Setup
    const { sender, alertSlackMessageStore } = buildSender();
    alertSlackMessageStore.create = async () => Promise.reject(new Error("db down"));

    // Action
    const result = await sender.send(sendInput({ resolvableTargetId: "cert-a" }));

    // Assert
    expect(result).toEqual({ success: true });
  });

  test("should still report delivery when the org's key is unavailable", async () => {
    // Setup
    const { sender, ciphers, alertSlackMessageStore } = buildSender();
    ciphers.failScopes.add("");

    // Action
    const result = await sender.send(sendInput({ resolvableTargetId: "cert-a" }));

    // Assert
    expect(result).toEqual({ success: true });
    expect(await storedMessages(alertSlackMessageStore)).toEqual([]);
  });
});

describe("updateSlackAppMessage", () => {
  const message = { text: "Resolved", blocks: [], attachments: [] };
  const target = {
    orgId: ORG_ID,
    workflowIntegrationId: INTEGRATION_ID,
    slackChannelId: "C0123ABCD",
    messageTs: "1.1",
    message
  };

  const refusedWith = (refusal: { failure: ChatPostFailure; providerError?: string }) => {
    const chatDeliveryService = new FakeChatDeliveryService();
    chatDeliveryService.refuse("C0123ABCD", refusal);
    return { chatDeliveryService };
  };

  test("should edit the stored message in place, within the alert's Slack limits", async () => {
    // Setup
    const chatDeliveryService = new FakeChatDeliveryService();

    // Action
    const result = await updateSlackAppMessage({ chatDeliveryService }, target);

    // Assert
    expect(result).toEqual({ result: SlackMessageUpdateResult.Updated });
    expect(chatDeliveryService.updates).toEqual([
      expect.objectContaining({
        orgId: ORG_ID,
        integrationId: INTEGRATION_ID,
        channelId: "C0123ABCD",
        messageId: "1.1",
        limits: { timeoutMs: 7000, retries: 2 }
      })
    ]);
    expect(JSON.stringify(chatDeliveryService.updates[0].message)).toContain("Resolved");
  });

  test("should give up on a message Slack no longer has", async () => {
    // Action
    const result = await updateSlackAppMessage(
      refusedWith({ failure: ChatPostFailure.Other, providerError: "message_not_found" }),
      target
    );

    // Assert
    expect(result).toEqual({ result: SlackMessageUpdateResult.Gone, error: "message_not_found" });
  });

  test("should give up when the Slack integration was deleted", async () => {
    // Setup
    const chatDeliveryService = new FakeChatDeliveryService().markMissing(INTEGRATION_ID);

    // Action
    const result = await updateSlackAppMessage({ chatDeliveryService }, target);

    // Assert
    expect(result.result).toBe(SlackMessageUpdateResult.Gone);
    expect(result.error).toMatch(/no longer exists/);
    expect(chatDeliveryService.updates).toHaveLength(0);
  });

  test("should give up on an edit Slack rejects as invalid, since a retry fails the same way", async () => {
    // Action
    const result = await updateSlackAppMessage(
      refusedWith({ failure: ChatPostFailure.Other, providerError: "invalid_blocks" }),
      target
    );

    // Assert
    expect(result).toEqual({ result: SlackMessageUpdateResult.Gone, error: "invalid_blocks" });
  });

  test("should ask for a retry when Slack has an outage", async () => {
    // Action
    const result = await updateSlackAppMessage(
      refusedWith({ failure: ChatPostFailure.Other, providerError: "internal_error" }),
      target
    );

    // Assert
    expect(result).toMatchObject({ result: SlackMessageUpdateResult.Retry });
  });

  // A reinstalled Slack app recovers the edits queued while it was disconnected.
  test("should ask for a retry when the Slack token was revoked", async () => {
    // Action
    const result = await updateSlackAppMessage(
      refusedWith({ failure: ChatPostFailure.AuthRejected, providerError: "token_revoked" }),
      target
    );

    // Assert
    expect(result).toEqual({ result: SlackMessageUpdateResult.Retry, error: "token_revoked" });
  });

  test("should ask for a retry when Slack rate limits the edit or can't be reached", async () => {
    // Action
    const rateLimited = await updateSlackAppMessage(refusedWith({ failure: ChatPostFailure.RateLimited }), target);
    const unreachable = await updateSlackAppMessage(refusedWith({ failure: ChatPostFailure.Unreachable }), target);

    // Assert
    expect(rateLimited).toMatchObject({ result: SlackMessageUpdateResult.Retry });
    expect(unreachable).toMatchObject({ result: SlackMessageUpdateResult.Retry });
  });
});
