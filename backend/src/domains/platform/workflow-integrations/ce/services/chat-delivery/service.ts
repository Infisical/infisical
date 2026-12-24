import { RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { logger } from "@app/lib/logger";

import { ChatMessage } from "../../models/chat-message";
import { ChatPostFailure, SlackDirectMessageReadiness, WorkflowIntegrationProvider } from "../../models/enums";
import { MicrosoftTeamsTokenKind } from "../../models/microsoft-teams-installation";
import { WorkflowIntegration } from "../../models/workflow-integration";
import {
  TChatPostLimits,
  TChatPostRefusal,
  TMicrosoftTeamsBot,
  TMicrosoftTeamsClient,
  TPostedMessage,
  TSlackClient,
  TWorkflowIntegrationsStores,
  TWorkflowIntegrationStore
} from "../dependencies";
import { configuredMicrosoftTeamsCredentials, microsoftTeamsToken } from "../helpers/microsoft-teams-access";
import { orgTokenCipher } from "../helpers/org-token-cipher";
import { isSlackDirectMessagingConfigured } from "../helpers/slack-direct-messages";

export type TPostChatMessageInput = {
  orgId: string;
  integrationId: string;
  message: ChatMessage;
  channelIds: string[];
  // Microsoft Teams only: the team the channels belong to.
  teamId?: string;
  limits?: TChatPostLimits;
};

// `message` says where a Slack message landed, for a caller that edits it later; Teams leaves it out.
export type TChannelOutcome =
  | { channelId: string; delivered: true; message?: TPostedMessage }
  | ({ channelId: string; delivered: false } & TChatPostRefusal);

export type TUpdateChatMessageInput = {
  orgId: string;
  integrationId: string;
  // As post reported it.
  channelId: string;
  messageId: string;
  message: ChatMessage;
  limits?: TChatPostLimits;
};

export type TChatUpdateResult =
  | { integrationMissing: true }
  | { integrationMissing: false; updated: true }
  | ({ integrationMissing: false; updated: false } & TChatPostRefusal);

// integrationMissing: the id is not an integration of the org (deleted, or never was), so nothing was sent.
export type TChatPostResult = { integrationMissing: true } | { integrationMissing: false; channels: TChannelOutcome[] };

export type TSlackDirectMessageInput = {
  orgId: string;
  integrationId: string;
  // Who to message: the workspace member Slack has this email for.
  email: string;
  message: ChatMessage;
  limits?: TChatPostLimits;
};

// `sent` names the Slack user and where the message landed, for a caller that edits it or matches a click to it.
export type TSlackDirectMessageResult =
  | { status: "integration-missing" }
  | { status: "needs-reconnect" }
  | { status: "no-slack-user" }
  | { status: "refused"; refusal: TChatPostRefusal }
  | { status: "sent"; slackUserId: string; message: { channelId: string; messageId: string } };

export type TSlackUserLookupResult =
  | { status: "integration-missing" }
  | { status: "found"; slackUserId: string }
  | { status: "not-found" }
  | { status: "refused"; refusal: TChatPostRefusal };

// refusal is null when Slack accepted the call.
export type TSlackActionResult =
  | { integrationMissing: true }
  | { integrationMissing: false; refusal: TChatPostRefusal | null };

export type TSlackModalResult =
  | { integrationMissing: true }
  | { integrationMissing: false; refusal: TChatPostRefusal | null; viewId: string | null };

export type TSlackUserEmailResult =
  | { status: "integration-missing" }
  | { status: "found"; email: string }
  | { status: "not-found" }
  | { status: "refused"; refusal: TChatPostRefusal };

export type TSlackUserDirectMessageResult =
  | { status: "integration-missing" }
  | { status: "needs-reconnect" }
  | { status: "refused"; refusal: TChatPostRefusal }
  | { status: "sent"; message: { channelId: string; messageId: string } };

// Slack calls made while a person waits (a click, a settings check) stop early rather than wait out a rate limit.
const SLACK_INTERACTIVE_LIMITS: TChatPostLimits = { timeoutMs: 7 * 1000, retries: 2 };

const toOutcome = (channelId: string, refusal: TChatPostRefusal | null): TChannelOutcome =>
  refusal ? { channelId, delivered: false, ...refusal } : { channelId, delivered: true };

const failEvery = (channelIds: string[], error: unknown): TChannelOutcome[] =>
  channelIds.map((channelId) => ({
    channelId,
    delivered: false,
    failure: ChatPostFailure.Other,
    providerError: error instanceof Error ? error.message : undefined
  }));

export type TChatDeliveryService = {
  // Posts the message to each channel, one at a time. A channel that refuses is reported and the rest still get it;
  // it never throws for a refused channel, an unreachable provider or an id it cannot post to.
  post(input: TPostChatMessageInput): Promise<TChatPostResult>;
  // Replaces a Slack message post sent. Like post, it never throws for a refusal: the caller decides whether to retry.
  update(input: TUpdateChatMessageInput): Promise<TChatUpdateResult>;
  // Whether the Slack integration can send DMs; null when the id is not a Slack integration of the org.
  slackDirectMessageReadiness(input: {
    orgId: string;
    integrationId: string;
  }): Promise<SlackDirectMessageReadiness | null>;
  // The Slack user with this email in the integration's workspace. Like post, it never throws for a refusal.
  findSlackUserByEmail(input: {
    orgId: string;
    integrationId: string;
    email: string;
    limits?: TChatPostLimits;
  }): Promise<TSlackUserLookupResult>;
  // Finds the Slack user by email and posts the message in the bot's DM with them. Never throws for a refusal.
  sendSlackDirectMessage(input: TSlackDirectMessageInput): Promise<TSlackDirectMessageResult>;
  // A message only that Slack user sees, in a channel the bot is in.
  postSlackEphemeral(input: {
    orgId: string;
    integrationId: string;
    channelId: string;
    slackUserId: string;
    text: string;
  }): Promise<TSlackActionResult>;
  // Opens a Slack modal for the user whose interaction carried triggerId.
  openSlackModal(input: {
    orgId: string;
    integrationId: string;
    triggerId: string;
    view: Record<string, unknown>;
  }): Promise<TSlackModalResult>;
  updateSlackModal(input: {
    orgId: string;
    integrationId: string;
    viewId: string;
    view: Record<string, unknown>;
  }): Promise<TSlackActionResult>;
  // Guests and unconfirmed emails are not-found: they don't prove who owns the address.
  findSlackUserEmail(input: {
    orgId: string;
    integrationId: string;
    slackUserId: string;
  }): Promise<TSlackUserEmailResult>;
  // Never throws for a refusal.
  sendSlackDirectMessageToUser(input: {
    orgId: string;
    integrationId: string;
    slackUserId: string;
    message: ChatMessage;
    threadMessageId?: string;
  }): Promise<TSlackUserDirectMessageResult>;
};

export class ChatDeliveryService implements TChatDeliveryService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TWorkflowIntegrationsStores>,
    private readonly workflowIntegrationStore: TWorkflowIntegrationStore,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly slackClient: TSlackClient,
    private readonly microsoftTeamsClient: TMicrosoftTeamsClient,
    private readonly microsoftTeamsBot: TMicrosoftTeamsBot,
    private readonly now: () => Date
  ) {}

  async post(input: TPostChatMessageInput): Promise<TChatPostResult> {
    const integration = await this.workflowIntegrationStore.findById(input.integrationId);
    // A message for the other provider has nowhere to go here, the same as an id that is not this org's.
    if (!integration?.belongsTo(input.orgId, input.message.provider)) {
      return { integrationMissing: true };
    }

    const channels =
      integration.provider === WorkflowIntegrationProvider.Slack
        ? await this.postToSlack(integration, input)
        : await this.postToMicrosoftTeams(integration, input);
    return { integrationMissing: false, channels };
  }

  private async postToSlack(integration: WorkflowIntegration, input: TPostChatMessageInput) {
    const record = input.message.toJSON();
    if (record.provider !== WorkflowIntegrationProvider.Slack) return [];

    let botToken: string;
    try {
      botToken = await this.slackBotToken(integration);
    } catch (error) {
      logger.error(error, `Unable to read the Slack bot token [integrationId=${integration.id}]`);
      return failEvery(input.channelIds, error);
    }

    const outcomes: TChannelOutcome[] = [];
    for (const channelId of input.channelIds) {
      // eslint-disable-next-line no-await-in-loop -- one channel at a time keeps us under Slack's per-workspace rate limit
      const result = await this.slackClient.postMessage({
        botToken,
        channelId,
        message: record.slack,
        limits: input.limits
      });
      outcomes.push(
        "refused" in result
          ? { channelId, delivered: false, ...result.refused }
          : { channelId, delivered: true, message: result.posted }
      );
    }
    return outcomes;
  }

  async update(input: TUpdateChatMessageInput): Promise<TChatUpdateResult> {
    const record = input.message.toJSON();
    if (record.provider !== WorkflowIntegrationProvider.Slack) {
      throw new RuleViolationError({ message: "Only a Slack message can be edited after it is posted" });
    }
    const integration = await this.findSlack(input.orgId, input.integrationId);
    if (!integration) return { integrationMissing: true };

    let botToken: string;
    try {
      botToken = await this.slackBotToken(integration);
    } catch (error) {
      // Without a providerError the caller treats this as worth retrying, like any outage on our side.
      logger.error(error, `Unable to read the Slack bot token [integrationId=${integration.id}]`);
      return { integrationMissing: false, updated: false, failure: ChatPostFailure.Other };
    }
    const refusal = await this.slackClient.updateMessage({
      botToken,
      channelId: input.channelId,
      messageId: input.messageId,
      message: record.slack,
      limits: input.limits
    });
    return refusal
      ? { integrationMissing: false, updated: false, ...refusal }
      : { integrationMissing: false, updated: true };
  }

  async slackDirectMessageReadiness({
    orgId,
    integrationId
  }: {
    orgId: string;
    integrationId: string;
  }): Promise<SlackDirectMessageReadiness | null> {
    const integration = await this.findSlack(orgId, integrationId);
    if (!integration) return null;
    if (integration.slackInstallation().canSendDirectMessages()) return SlackDirectMessageReadiness.Ready;
    return (await isSlackDirectMessagingConfigured(this.instanceConfigService))
      ? SlackDirectMessageReadiness.NeedsReconnect
      : SlackDirectMessageReadiness.InstanceNotConfigured;
  }

  async findSlackUserByEmail(input: {
    orgId: string;
    integrationId: string;
    email: string;
    limits?: TChatPostLimits;
  }): Promise<TSlackUserLookupResult> {
    const integration = await this.findSlack(input.orgId, input.integrationId);
    if (!integration) return { status: "integration-missing" };

    const found = await this.slackClient.lookupUserByEmail({
      botToken: await this.slackBotToken(integration),
      email: input.email,
      limits: input.limits ?? SLACK_INTERACTIVE_LIMITS
    });
    if ("refused" in found) return { status: "refused", refusal: found.refused };
    return found.slackUserId ? { status: "found", slackUserId: found.slackUserId } : { status: "not-found" };
  }

  async sendSlackDirectMessage(input: TSlackDirectMessageInput): Promise<TSlackDirectMessageResult> {
    const record = input.message.toJSON();
    if (record.provider !== WorkflowIntegrationProvider.Slack) {
      throw new RuleViolationError({ message: "Only a Slack message can be sent as a Slack direct message" });
    }
    const integration = await this.findSlack(input.orgId, input.integrationId);
    if (!integration) return { status: "integration-missing" };
    if (!integration.slackInstallation().canSendDirectMessages()) return { status: "needs-reconnect" };

    const botToken = await this.slackBotToken(integration);
    const limits = input.limits ?? SLACK_INTERACTIVE_LIMITS;
    const found = await this.slackClient.lookupUserByEmail({ botToken, email: input.email, limits });
    if ("refused" in found) return { status: "refused", refusal: found.refused };
    if (!found.slackUserId) return { status: "no-slack-user" };

    const opened = await this.slackClient.openDirectMessage({ botToken, slackUserId: found.slackUserId, limits });
    if ("refused" in opened) return { status: "refused", refusal: opened.refused };

    const result = await this.slackClient.postMessage({
      botToken,
      channelId: opened.channelId,
      message: record.slack,
      limits
    });
    if ("refused" in result) return { status: "refused", refusal: result.refused };
    if (!result.posted.messageId) return { status: "refused", refusal: { failure: ChatPostFailure.Other } };
    return {
      status: "sent",
      slackUserId: found.slackUserId,
      message: { channelId: result.posted.channelId, messageId: result.posted.messageId }
    };
  }

  async postSlackEphemeral(input: {
    orgId: string;
    integrationId: string;
    channelId: string;
    slackUserId: string;
    text: string;
  }): Promise<TSlackActionResult> {
    const integration = await this.findSlack(input.orgId, input.integrationId);
    if (!integration) return { integrationMissing: true };
    const refusal = await this.slackClient.postEphemeral({
      botToken: await this.slackBotToken(integration),
      channelId: input.channelId,
      slackUserId: input.slackUserId,
      text: input.text,
      limits: SLACK_INTERACTIVE_LIMITS
    });
    return { integrationMissing: false, refusal };
  }

  async openSlackModal(input: {
    orgId: string;
    integrationId: string;
    triggerId: string;
    view: Record<string, unknown>;
  }): Promise<TSlackModalResult> {
    const integration = await this.findSlack(input.orgId, input.integrationId);
    if (!integration) return { integrationMissing: true };
    const opened = await this.slackClient.openModal({
      botToken: await this.slackBotToken(integration),
      triggerId: input.triggerId,
      view: input.view,
      limits: SLACK_INTERACTIVE_LIMITS
    });
    return "refused" in opened
      ? { integrationMissing: false, refusal: opened.refused, viewId: null }
      : { integrationMissing: false, refusal: null, viewId: opened.viewId };
  }

  async updateSlackModal(input: {
    orgId: string;
    integrationId: string;
    viewId: string;
    view: Record<string, unknown>;
  }): Promise<TSlackActionResult> {
    const integration = await this.findSlack(input.orgId, input.integrationId);
    if (!integration) return { integrationMissing: true };
    const refusal = await this.slackClient.updateModal({
      botToken: await this.slackBotToken(integration),
      viewId: input.viewId,
      view: input.view,
      limits: SLACK_INTERACTIVE_LIMITS
    });
    return { integrationMissing: false, refusal };
  }

  async findSlackUserEmail(input: {
    orgId: string;
    integrationId: string;
    slackUserId: string;
  }): Promise<TSlackUserEmailResult> {
    const integration = await this.findSlack(input.orgId, input.integrationId);
    if (!integration) return { status: "integration-missing" };
    const found = await this.slackClient.findUserEmail({
      botToken: await this.slackBotToken(integration),
      slackUserId: input.slackUserId,
      limits: SLACK_INTERACTIVE_LIMITS
    });
    if ("refused" in found) return { status: "refused", refusal: found.refused };
    return found.email ? { status: "found", email: found.email } : { status: "not-found" };
  }

  async sendSlackDirectMessageToUser(input: {
    orgId: string;
    integrationId: string;
    slackUserId: string;
    message: ChatMessage;
    threadMessageId?: string;
  }): Promise<TSlackUserDirectMessageResult> {
    const record = input.message.toJSON();
    if (record.provider !== WorkflowIntegrationProvider.Slack) {
      throw new RuleViolationError({ message: "Only a Slack message can be sent as a Slack direct message" });
    }
    const integration = await this.findSlack(input.orgId, input.integrationId);
    if (!integration) return { status: "integration-missing" };
    if (!integration.slackInstallation().canSendDirectMessages()) return { status: "needs-reconnect" };

    const botToken = await this.slackBotToken(integration);
    const opened = await this.slackClient.openDirectMessage({
      botToken,
      slackUserId: input.slackUserId,
      limits: SLACK_INTERACTIVE_LIMITS
    });
    if ("refused" in opened) return { status: "refused", refusal: opened.refused };

    const result = await this.slackClient.postMessage({
      botToken,
      channelId: opened.channelId,
      message: record.slack,
      threadId: input.threadMessageId,
      limits: SLACK_INTERACTIVE_LIMITS
    });
    if ("refused" in result) return { status: "refused", refusal: result.refused };
    if (!result.posted.messageId) return { status: "refused", refusal: { failure: ChatPostFailure.Other } };
    return { status: "sent", message: { channelId: result.posted.channelId, messageId: result.posted.messageId } };
  }

  private async findSlack(orgId: string, integrationId: string): Promise<WorkflowIntegration | null> {
    const integration = await this.workflowIntegrationStore.findById(integrationId);
    return integration?.belongsTo(orgId, WorkflowIntegrationProvider.Slack) ? integration : null;
  }

  private async slackBotToken(integration: WorkflowIntegration): Promise<string> {
    const cipher = await orgTokenCipher(this.kmsDataKeyService, integration.orgId);
    return cipher.decrypt(integration.slackInstallation().encryptedBotAccessToken);
  }

  private async postToMicrosoftTeams(integration: WorkflowIntegration, input: TPostChatMessageInput) {
    const record = input.message.toJSON();
    if (record.provider !== WorkflowIntegrationProvider.MicrosoftTeams) return [];
    const { teamId } = input;
    if (!teamId)
      throw new RuleViolationError({ message: "A Microsoft Teams message needs the team its channels are in" });

    let botToken: string;
    try {
      if (!this.microsoftTeamsBot.isInitialized()) {
        throw new RuleViolationError({
          message: "Unable to send notification because the Microsoft Teams bot is uninitialized"
        });
      }
      const credentials = await configuredMicrosoftTeamsCredentials(this.instanceConfigService);
      botToken = await microsoftTeamsToken(
        {
          transactionRunner: this.transactionRunner,
          kmsDataKeyService: this.kmsDataKeyService,
          instanceConfigService: this.instanceConfigService,
          microsoftTeamsClient: this.microsoftTeamsClient,
          now: this.now
        },
        integration,
        credentials,
        MicrosoftTeamsTokenKind.BotFramework
      );
    } catch (error) {
      logger.error(error, `Unable to post to Microsoft Teams [integrationId=${integration.id}]`);
      return failEvery(input.channelIds, error);
    }

    const outcomes: TChannelOutcome[] = [];
    for (const channelId of input.channelIds) {
      // eslint-disable-next-line no-await-in-loop -- in order, so a channel list reads top to bottom in the team
      const refusal = await this.microsoftTeamsClient.sendChannelCard({
        botToken,
        teamId,
        channelId,
        adaptiveCard: record.microsoftTeams.adaptiveCard
      });
      outcomes.push(toOutcome(channelId, refusal));
    }
    return outcomes;
  }
}
