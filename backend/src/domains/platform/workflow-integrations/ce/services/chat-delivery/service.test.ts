import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { ChatMessage } from "../../models/chat-message";
import { ChatPostFailure, SlackDirectMessageReadiness } from "../../models/enums";
import { MicrosoftTeamsTokenKind } from "../../models/microsoft-teams-installation";
import { SLACK_CHANNEL_BOT_SCOPES, SlackInstallation } from "../../models/slack-installation";
import { buildWorkflowIntegrations, TEAMS_CREDENTIALS } from "../../testing/build-workflow-integrations";
import {
  microsoftTeamsIntegration,
  slackInstallation,
  slackIntegration
} from "../../testing/workflow-integration-fixture";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const NOW = new Date("2026-03-01T12:00:00.000Z");
const MINUTE = 60 * 1000;

const build = (options: Parameters<typeof buildWorkflowIntegrations>[0] = { microsoftTeams: TEAMS_CREDENTIALS }) =>
  buildWorkflowIntegrations({ now: () => NOW, ...options });

type TH = Awaited<ReturnType<typeof build>>;

const slackMessage = ChatMessage.slack({ text: "Secret expiring" });
const card = { type: "AdaptiveCard", body: [] };
const teamsMessage = ChatMessage.microsoftTeams({ adaptiveCard: card });

const seedSlack = async (h: TH, orgId: string, token: string, botScopes?: string[]) =>
  h.seed(
    slackIntegration({
      orgId,
      installation: SlackInstallation.restore({
        ...slackInstallation(botScopes ? { botScopes } : {}).toJSON(),
        encryptedBotAccessToken: await h.encryptForOrg(orgId, token)
      })
    })
  );

const seedSlackWithUnreadableToken = async (h: TH, orgId: string) =>
  h.seed(
    slackIntegration({
      orgId,
      installation: SlackInstallation.restore({
        ...slackInstallation().toJSON(),
        encryptedBotAccessToken: await h.encryptForOrg(randomUUID(), "xoxb-other-org")
      })
    })
  );

const seedTeams = async (h: TH, orgId: string, bot?: { value: string; expiresInMs: number }) => {
  const integration = microsoftTeamsIntegration({ orgId });
  integration.markInstalled();
  if (bot) {
    const cipher = await h.encryptForOrg(orgId, bot.value);
    integration.changeMicrosoftTeamsInstallation((teams) =>
      teams.withToken(MicrosoftTeamsTokenKind.BotFramework, cipher, new Date(NOW.getTime() + bot.expiresInMs))
    );
  }
  return h.seed(integration);
};

const initializeBot = (h: TH) =>
  h.microsoftTeamsBot.initialize({ appId: TEAMS_CREDENTIALS.appId, clientSecret: TEAMS_CREDENTIALS.clientSecret });

describe("ChatDeliveryService.post to Slack", () => {
  test("should post to every channel in order with the decrypted bot token and the message", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-secret");

    // Action
    const result = await h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: slackMessage,
      channelIds: ["C1", "C2", "C3"]
    });

    // Assert
    expect(result).toEqual({
      integrationMissing: false,
      channels: ["C1", "C2", "C3"].map((channelId) => ({
        channelId,
        delivered: true,
        message: { channelId, messageId: expect.any(String) as string }
      }))
    });
    expect(h.slackClient.posted.map((post) => [post.channelId, post.botToken, post.message])).toEqual([
      ["C1", "xoxb-secret", { text: "Secret expiring" }],
      ["C2", "xoxb-secret", { text: "Secret expiring" }],
      ["C3", "xoxb-secret", { text: "Secret expiring" }]
    ]);
  });

  test("should report a refused channel with its failure and provider error while the others are delivered", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-secret");
    h.slackClient.refuse("C2", { failure: ChatPostFailure.NotInChannel, providerError: "not_in_channel" });

    // Action
    const result = await h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: slackMessage,
      channelIds: ["C1", "C2", "C3"]
    });

    // Assert
    expect(result).toEqual({
      integrationMissing: false,
      channels: [
        { channelId: "C1", delivered: true, message: { channelId: "C1", messageId: expect.any(String) as string } },
        { channelId: "C2", delivered: false, failure: ChatPostFailure.NotInChannel, providerError: "not_in_channel" },
        { channelId: "C3", delivered: true, message: { channelId: "C3", messageId: expect.any(String) as string } }
      ]
    });
    expect(h.slackClient.posted.map((post) => post.channelId)).toEqual(["C1", "C2", "C3"]);
  });

  test("should pass the limits through to Slack", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-secret");

    // Action
    await h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: slackMessage,
      channelIds: ["C1"],
      limits: { timeoutMs: 2000, retries: 1 }
    });

    // Assert
    expect(h.slackClient.posted.map((post) => post.limits)).toEqual([{ timeoutMs: 2000, retries: 1 }]);
  });

  test("should report every channel as failed instead of throwing when the bot token cannot be decrypted", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlackWithUnreadableToken(h, orgId);

    // Action
    const result = await h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: slackMessage,
      channelIds: ["C1", "C2"]
    });

    // Assert
    expect(result).toMatchObject({
      integrationMissing: false,
      channels: [
        { channelId: "C1", delivered: false, failure: ChatPostFailure.Other },
        { channelId: "C2", delivered: false, failure: ChatPostFailure.Other }
      ]
    });
    expect(h.slackClient.posted).toHaveLength(0);
  });

  test("should report another org's integration as missing and post nothing", async () => {
    // Setup
    const h = await build();
    const integration = await seedSlack(h, randomUUID(), "xoxb-theirs");

    // Action
    const result = await h.module.chatDeliveryService.post({
      orgId: randomUUID(),
      integrationId: integration.id,
      message: slackMessage,
      channelIds: ["C1"]
    });

    // Assert
    expect(result).toEqual({ integrationMissing: true });
    expect(h.slackClient.posted).toEqual([]);
  });

  test("should report an unknown integration as missing and post nothing", async () => {
    // Setup
    const h = await build();

    // Action
    const result = await h.module.chatDeliveryService.post({
      orgId: randomUUID(),
      integrationId: randomUUID(),
      message: slackMessage,
      channelIds: ["C1"]
    });

    // Assert
    expect(result).toEqual({ integrationMissing: true });
    expect(h.slackClient.posted).toEqual([]);
  });

  test("should report the integration missing and post nothing when a Microsoft Teams message names a Slack integration", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-secret");

    // Action
    const result = h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: teamsMessage,
      channelIds: ["C1"],
      teamId: "team-1"
    });

    // Assert
    await expect(result).resolves.toEqual({ integrationMissing: true });
    expect([h.slackClient.posted, h.microsoftTeamsClient.sent]).toEqual([[], []]);
  });
});

describe("ChatDeliveryService.update", () => {
  test("should edit the Slack message post sent, with the decrypted bot token", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-secret");
    const edited = ChatMessage.slack({ text: "Secret rotated" });

    // Action
    const result = await h.module.chatDeliveryService.update({
      orgId,
      integrationId: integration.id,
      channelId: "C1",
      messageId: "1700000001.000100",
      message: edited
    });

    // Assert
    expect(result).toEqual({ integrationMissing: false, updated: true });
    expect(h.slackClient.updated.map((u) => [u.channelId, u.messageId, u.botToken, u.message])).toEqual([
      ["C1", "1700000001.000100", "xoxb-secret", { text: "Secret rotated" }]
    ]);
  });

  test("should report Slack's refusal without throwing", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-secret");
    h.slackClient.refuse("C1", { failure: ChatPostFailure.Other, providerError: "message_not_found" });

    // Action
    const result = await h.module.chatDeliveryService.update({
      orgId,
      integrationId: integration.id,
      channelId: "C1",
      messageId: "1700000001.000100",
      message: slackMessage
    });

    // Assert
    expect(result).toEqual({
      integrationMissing: false,
      updated: false,
      failure: ChatPostFailure.Other,
      providerError: "message_not_found"
    });
  });

  test("should report an edit with an unreadable bot token as failed, without a provider error, instead of throwing", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlackWithUnreadableToken(h, orgId);

    // Action
    const result = await h.module.chatDeliveryService.update({
      orgId,
      integrationId: integration.id,
      channelId: "C1",
      messageId: "1700000001.000100",
      message: slackMessage
    });

    // Assert
    expect(result).toEqual({ integrationMissing: false, updated: false, failure: ChatPostFailure.Other });
    expect(h.slackClient.updated).toHaveLength(0);
  });

  test("should report the integration missing for another org's integration and edit nothing", async () => {
    // Setup
    const h = await build();
    const integration = await seedSlack(h, randomUUID(), "xoxb-secret");

    // Action
    const result = await h.module.chatDeliveryService.update({
      orgId: randomUUID(),
      integrationId: integration.id,
      channelId: "C1",
      messageId: "1700000001.000100",
      message: slackMessage
    });

    // Assert
    expect(result).toEqual({ integrationMissing: true });
    expect(h.slackClient.updated).toEqual([]);
  });

  test("should refuse to edit a Microsoft Teams message", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedTeams(h, orgId);

    // Action
    const result = h.module.chatDeliveryService.update({
      orgId,
      integrationId: integration.id,
      channelId: "ch-1",
      messageId: "activity-1",
      message: teamsMessage
    });

    // Assert
    await expect(result).rejects.toThrow("Only a Slack message can be edited after it is posted");
  });
});

describe("ChatDeliveryService.slackDirectMessageReadiness", () => {
  test("should be ready for an install with the DM scopes", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-1");

    // Action
    const readiness = await h.module.chatDeliveryService.slackDirectMessageReadiness({
      orgId,
      integrationId: integration.id
    });

    // Assert
    expect(readiness).toBe(SlackDirectMessageReadiness.Ready);
  });

  test("should ask for a reconnect when the instance's Slack app is set up for DMs but the install predates it", async () => {
    // Setup
    const h = await build({ slack: { clientId: "id", clientSecret: "secret", signingSecret: "signing" } });
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-1", SLACK_CHANNEL_BOT_SCOPES);

    // Action
    const readiness = await h.module.chatDeliveryService.slackDirectMessageReadiness({
      orgId,
      integrationId: integration.id
    });

    // Assert
    expect(readiness).toBe(SlackDirectMessageReadiness.NeedsReconnect);
  });

  test("should say the instance is not set up when it has no Slack signing secret", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-1", SLACK_CHANNEL_BOT_SCOPES);

    // Action
    const readiness = await h.module.chatDeliveryService.slackDirectMessageReadiness({
      orgId,
      integrationId: integration.id
    });

    // Assert
    expect(readiness).toBe(SlackDirectMessageReadiness.InstanceNotConfigured);
  });

  test("should answer null for another org's integration and for a Teams integration", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const theirs = await seedSlack(h, randomUUID(), "xoxb-1");
    const teams = await seedTeams(h, orgId);

    // Action
    const results = await Promise.all(
      [theirs.id, teams.id].map((integrationId) =>
        h.module.chatDeliveryService.slackDirectMessageReadiness({ orgId, integrationId })
      )
    );

    // Assert
    expect(results).toEqual([null, null]);
  });
});

describe("ChatDeliveryService.sendSlackDirectMessage", () => {
  test("should find the Slack user by email and post in the bot's DM with them", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-dm");
    h.slackClient.addMember("ada@example.com", "U-ada");

    // Action
    const result = await h.module.chatDeliveryService.sendSlackDirectMessage({
      orgId,
      integrationId: integration.id,
      email: "ada@example.com",
      message: slackMessage
    });

    // Assert
    expect(result).toEqual({
      status: "sent",
      slackUserId: "U-ada",
      message: { channelId: "DU-ada", messageId: expect.any(String) as string }
    });
    expect(h.slackClient.posted).toEqual([
      {
        botToken: "xoxb-dm",
        channelId: "DU-ada",
        message: { text: "Secret expiring" },
        limits: { timeoutMs: 7000, retries: 2 }
      }
    ]);
  });

  test("should send nothing when no Slack user has the email", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-dm");

    // Action
    const result = await h.module.chatDeliveryService.sendSlackDirectMessage({
      orgId,
      integrationId: integration.id,
      email: "nobody@example.com",
      message: slackMessage
    });

    // Assert
    expect(result).toEqual({ status: "no-slack-user" });
    expect(h.slackClient.posted).toEqual([]);
  });

  test("should send nothing through an install without the DM scopes", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-dm", SLACK_CHANNEL_BOT_SCOPES);
    h.slackClient.addMember("ada@example.com", "U-ada");

    // Action
    const result = await h.module.chatDeliveryService.sendSlackDirectMessage({
      orgId,
      integrationId: integration.id,
      email: "ada@example.com",
      message: slackMessage
    });

    // Assert
    expect(result).toEqual({ status: "needs-reconnect" });
    expect(h.slackClient.lookups).toEqual([]);
  });

  test("should report a revoked token as a refusal instead of throwing", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-dm");
    h.slackClient.refuseLookups({ failure: ChatPostFailure.AuthRejected, providerError: "token_revoked" });

    // Action
    const result = await h.module.chatDeliveryService.sendSlackDirectMessage({
      orgId,
      integrationId: integration.id,
      email: "ada@example.com",
      message: slackMessage
    });

    // Assert
    expect(result).toEqual({
      status: "refused",
      refusal: { failure: ChatPostFailure.AuthRejected, providerError: "token_revoked" }
    });
  });

  test("should not send through another org's integration", async () => {
    // Setup
    const h = await build();
    const integration = await seedSlack(h, randomUUID(), "xoxb-theirs");
    h.slackClient.addMember("ada@example.com", "U-ada");

    // Action
    const result = await h.module.chatDeliveryService.sendSlackDirectMessage({
      orgId: randomUUID(),
      integrationId: integration.id,
      email: "ada@example.com",
      message: slackMessage
    });

    // Assert
    expect(result).toEqual({ status: "integration-missing" });
    expect(h.slackClient.posted).toEqual([]);
  });
});

describe("ChatDeliveryService.findSlackUserByEmail", () => {
  test("should answer found, not found, or the refusal", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-1");
    h.slackClient.addMember("ada@example.com", "U-ada");
    const find = (email: string) =>
      h.module.chatDeliveryService.findSlackUserByEmail({ orgId, integrationId: integration.id, email });

    // Action
    const found = await find("ada@example.com");
    const missing = await find("bob@example.com");
    h.slackClient.refuseLookups({ failure: ChatPostFailure.RateLimited });
    const refused = await find("ada@example.com");

    // Assert
    expect(found).toEqual({ status: "found", slackUserId: "U-ada" });
    expect(missing).toEqual({ status: "not-found" });
    expect(refused).toEqual({ status: "refused", refusal: { failure: ChatPostFailure.RateLimited } });
  });
});

describe("ChatDeliveryService.postSlackEphemeral / openSlackModal", () => {
  test("should reply to one user and open a modal with the decrypted bot token", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedSlack(h, orgId, "xoxb-1");

    // Action
    const replied = await h.module.chatDeliveryService.postSlackEphemeral({
      orgId,
      integrationId: integration.id,
      channelId: "D1",
      slackUserId: "U1",
      text: "Already approved."
    });
    const opened = await h.module.chatDeliveryService.openSlackModal({
      orgId,
      integrationId: integration.id,
      triggerId: "trigger-1",
      view: { type: "modal" }
    });

    // Assert
    expect([replied, opened]).toEqual([
      { integrationMissing: false, refusal: null },
      { integrationMissing: false, refusal: null, viewId: "V1" }
    ]);
    expect(h.slackClient.ephemerals).toEqual([
      { botToken: "xoxb-1", channelId: "D1", slackUserId: "U1", text: "Already approved." }
    ]);
    expect(h.slackClient.modals).toEqual([{ botToken: "xoxb-1", triggerId: "trigger-1", view: { type: "modal" } }]);
  });

  test("should reach nothing through another org's integration", async () => {
    // Setup
    const h = await build();
    const integration = await seedSlack(h, randomUUID(), "xoxb-theirs");

    // Action
    const replied = await h.module.chatDeliveryService.postSlackEphemeral({
      orgId: randomUUID(),
      integrationId: integration.id,
      channelId: "D1",
      slackUserId: "U1",
      text: "hi"
    });

    // Assert
    expect(replied).toEqual({ integrationMissing: true });
    expect(h.slackClient.ephemerals).toEqual([]);
  });
});

describe("ChatDeliveryService.post to Microsoft Teams", () => {
  test("should send the card to each channel with a bot token", async () => {
    // Setup
    const h = await build();
    initializeBot(h);
    const orgId = randomUUID();
    const integration = await seedTeams(h, orgId);
    const { tenantId } = integration.microsoftTeamsInstallation();

    // Action
    const result = await h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: teamsMessage,
      channelIds: ["ch-1", "ch-2"],
      teamId: "team-1"
    });

    // Assert
    expect(result).toEqual({
      integrationMissing: false,
      channels: [
        { channelId: "ch-1", delivered: true },
        { channelId: "ch-2", delivered: true }
      ]
    });
    expect(h.microsoftTeamsClient.sent).toEqual([
      { botToken: `bot-framework-token-${tenantId}-1`, teamId: "team-1", channelId: "ch-1", adaptiveCard: card },
      { botToken: `bot-framework-token-${tenantId}-1`, teamId: "team-1", channelId: "ch-2", adaptiveCard: card }
    ]);
  });

  test("should report a refused channel while the others are delivered", async () => {
    // Setup
    const h = await build();
    initializeBot(h);
    const orgId = randomUUID();
    const integration = await seedTeams(h, orgId);
    h.microsoftTeamsClient.refuse("ch-2", { failure: ChatPostFailure.Archived });

    // Action
    const result = await h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: teamsMessage,
      channelIds: ["ch-1", "ch-2"],
      teamId: "team-1"
    });

    // Assert
    expect(result).toEqual({
      integrationMissing: false,
      channels: [
        { channelId: "ch-1", delivered: true },
        { channelId: "ch-2", delivered: false, failure: ChatPostFailure.Archived }
      ]
    });
  });

  test("should refuse a message without the team id and send nothing", async () => {
    // Setup
    const h = await build();
    initializeBot(h);
    const orgId = randomUUID();
    const integration = await seedTeams(h, orgId);

    // Action
    const result = h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: teamsMessage,
      channelIds: ["ch-1"]
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("A Microsoft Teams message needs the team its channels are in");
    expect(h.microsoftTeamsClient.sent).toEqual([]);
  });

  test("should report every channel as failed when the bot is uninitialized instead of throwing", async () => {
    // Setup
    const h = await build();
    const orgId = randomUUID();
    const integration = await seedTeams(h, orgId);

    // Action
    const result = await h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: teamsMessage,
      channelIds: ["ch-1", "ch-2"],
      teamId: "team-1"
    });

    // Assert
    const providerError = "Unable to send notification because the Microsoft Teams bot is uninitialized";
    expect(result).toEqual({
      integrationMissing: false,
      channels: [
        { channelId: "ch-1", delivered: false, failure: ChatPostFailure.Other, providerError },
        { channelId: "ch-2", delivered: false, failure: ChatPostFailure.Other, providerError }
      ]
    });
    expect(h.microsoftTeamsClient.sent).toEqual([]);
  });

  test("should report every channel as failed when the instance credentials are incomplete", async () => {
    // Setup
    const h = await build({});
    initializeBot(h);
    const orgId = randomUUID();
    const integration = await seedTeams(h, orgId);

    // Action
    const result = await h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: teamsMessage,
      channelIds: ["ch-1"],
      teamId: "team-1"
    });

    // Assert
    expect(result).toEqual({
      integrationMissing: false,
      channels: [
        {
          channelId: "ch-1",
          delivered: false,
          failure: ChatPostFailure.Other,
          providerError: "Microsoft Teams app ID, client secret, or bot ID is not set"
        }
      ]
    });
    expect(h.microsoftTeamsClient.sent).toEqual([]);
  });

  test("should report every channel as failed when Microsoft does not issue a token", async () => {
    // Setup
    const h = await build();
    initializeBot(h);
    h.microsoftTeamsClient.failTokens = true;
    const orgId = randomUUID();
    const integration = await seedTeams(h, orgId);

    // Action
    const result = await h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: teamsMessage,
      channelIds: ["ch-1"],
      teamId: "team-1"
    });

    // Assert
    expect(result).toMatchObject({
      integrationMissing: false,
      channels: [{ channelId: "ch-1", delivered: false, failure: ChatPostFailure.Other }]
    });
    expect(h.microsoftTeamsClient.sent).toEqual([]);
  });

  test("should reuse a cached bot token with more than five minutes left", async () => {
    // Setup
    const h = await build();
    initializeBot(h);
    const orgId = randomUUID();
    const integration = await seedTeams(h, orgId, { value: "cached-bot-token", expiresInMs: 6 * MINUTE });

    // Action
    await h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: teamsMessage,
      channelIds: ["ch-1"],
      teamId: "team-1"
    });

    // Assert
    expect(h.microsoftTeamsClient.issued).toEqual([]);
    expect(h.microsoftTeamsClient.sent.map((sent) => sent.botToken)).toEqual(["cached-bot-token"]);
  });

  test("should refresh a stale bot token, send with the new one and save it encrypted", async () => {
    // Setup
    const h = await build();
    initializeBot(h);
    const orgId = randomUUID();
    const integration = await seedTeams(h, orgId, { value: "stale-bot-token", expiresInMs: 4 * MINUTE });
    const { tenantId } = integration.microsoftTeamsInstallation();

    // Action
    await h.module.chatDeliveryService.post({
      orgId,
      integrationId: integration.id,
      message: teamsMessage,
      channelIds: ["ch-1"],
      teamId: "team-1"
    });

    // Assert
    const stored = await h.memory.workflowIntegrationStore.findById(integration.id);
    const saved = stored!.microsoftTeamsInstallation().toJSON().encryptedBotAccessToken!;
    expect(h.microsoftTeamsClient.sent.map((sent) => sent.botToken)).toEqual([`bot-framework-token-${tenantId}-1`]);
    expect(await h.decryptForOrg(orgId, saved)).toBe(`bot-framework-token-${tenantId}-1`);
  });
});
