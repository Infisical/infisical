/* eslint-disable class-methods-use-this */
import type { IncomingMessage, ServerResponse } from "node:http";

import { TSlackMessage } from "../models/chat-message";
import {
  TChatPostLimits,
  TChatPostRefusal,
  TSlackAppCredentials,
  TSlackChannel,
  TSlackClient,
  TSlackOAuthInstall
} from "../services/dependencies";

export class FakeSlackClient implements TSlackClient {
  readonly posted: {
    botToken: string;
    channelId: string;
    message: TSlackMessage;
    threadId?: string;
    limits?: TChatPostLimits;
  }[] = [];

  readonly updated: {
    botToken: string;
    channelId: string;
    messageId: string;
    message: TSlackMessage;
    limits?: TChatPostLimits;
  }[] = [];

  readonly ephemerals: { botToken: string; channelId: string; slackUserId: string; text: string }[] = [];

  readonly modals: { botToken: string; triggerId: string; view: Record<string, unknown> }[] = [];

  readonly modalUpdates: { botToken: string; viewId: string; view: Record<string, unknown> }[] = [];

  private readonly emailsBySlackUserId = new Map<string, string>();

  readonly lookups: { botToken: string; email: string; limits?: TChatPostLimits }[] = [];

  installUrls: { scopes: string[]; metadata: string }[] = [];

  private nextMessageId = 1700000000;

  // Workspace members by email, for lookupUserByEmail.
  private readonly slackUserIdsByEmail = new Map<string, string>();

  // A refusal every lookup returns, such as a revoked token.
  private lookupRefusal: TChatPostRefusal | null = null;

  // What the next OAuth callback hands to onInstall.
  nextInstall: Partial<TSlackOAuthInstall> = {};

  private readonly channelsByToken = new Map<string, TSlackChannel[]>();

  private readonly refusals = new Map<string, TChatPostRefusal>();

  setChannels = (botToken: string, channels: TSlackChannel[]) => {
    this.channelsByToken.set(botToken, channels);
  };

  refuse = (channelId: string, refusal: TChatPostRefusal) => {
    this.refusals.set(channelId, refusal);
  };

  addMember = (email: string, slackUserId: string) => {
    this.slackUserIdsByEmail.set(email, slackUserId);
    this.emailsBySlackUserId.set(slackUserId, email);
  };

  refuseLookups = (refusal: TChatPostRefusal | null) => {
    this.lookupRefusal = refusal;
  };

  // The DM channel conversations.open returns for a user.
  static directMessageChannel = (slackUserId: string) => `D${slackUserId}`;

  generateInstallUrl = async (input: {
    credentials: TSlackAppCredentials;
    scopes: string[];
    metadata: string;
    redirectUri: string;
  }) => {
    this.installUrls.push({ scopes: input.scopes, metadata: input.metadata });
    return `https://slack.test/install?client_id=${encodeURIComponent(input.credentials.clientId)}&redirect_uri=${encodeURIComponent(input.redirectUri)}&metadata=${encodeURIComponent(input.metadata)}`;
  };

  handleOAuthCallback = async (input: {
    credentials: TSlackAppCredentials;
    request: IncomingMessage;
    response: ServerResponse;
    onInstall(install: TSlackOAuthInstall): Promise<void>;
    onSuccess(metadata: string | undefined): Promise<void>;
    onFailure(): Promise<void>;
  }) => {
    const install: TSlackOAuthInstall = {
      isEnterpriseInstall: false,
      metadata: undefined,
      teamId: "T1",
      teamName: "Team",
      slackUserId: "U1",
      slackAppId: "A1",
      botAccessToken: "xoxb-fake",
      slackBotId: "B1",
      slackBotUserId: "UB1",
      botScopes: [],
      ...this.nextInstall
    };

    try {
      await input.onInstall(install);
    } catch {
      await input.onFailure();
      return;
    }
    await input.onSuccess(install.metadata);
  };

  listChannels = async (botToken: string) => this.channelsByToken.get(botToken) ?? [];

  postMessage = async (input: {
    botToken: string;
    channelId: string;
    message: TSlackMessage;
    threadId?: string;
    limits?: TChatPostLimits;
  }) => {
    this.posted.push({
      botToken: input.botToken,
      channelId: input.channelId,
      message: input.message,
      threadId: input.threadId,
      limits: input.limits
    });
    const refusal = this.refusals.get(input.channelId);
    if (refusal) return { refused: refusal };
    this.nextMessageId += 1;
    return { posted: { channelId: input.channelId, messageId: `${this.nextMessageId}.000100` } };
  };

  updateMessage = async (input: {
    botToken: string;
    channelId: string;
    messageId: string;
    message: TSlackMessage;
    limits?: TChatPostLimits;
  }) => {
    const refusal = this.refusals.get(input.channelId);
    if (refusal) return refusal;
    this.updated.push(input);
    return null;
  };

  lookupUserByEmail = async (input: { botToken: string; email: string; limits?: TChatPostLimits }) => {
    this.lookups.push(input);
    if (this.lookupRefusal) return { refused: this.lookupRefusal };
    return { slackUserId: this.slackUserIdsByEmail.get(input.email) ?? null };
  };

  findUserEmail = async (input: { botToken: string; slackUserId: string }) => {
    if (this.lookupRefusal) return { refused: this.lookupRefusal };
    return { email: this.emailsBySlackUserId.get(input.slackUserId) ?? null };
  };

  openDirectMessage = async (input: { botToken: string; slackUserId: string }) => ({
    channelId: FakeSlackClient.directMessageChannel(input.slackUserId)
  });

  postEphemeral = async (input: { botToken: string; channelId: string; slackUserId: string; text: string }) => {
    const refusal = this.refusals.get(input.channelId);
    if (refusal) return refusal;
    this.ephemerals.push({
      botToken: input.botToken,
      channelId: input.channelId,
      slackUserId: input.slackUserId,
      text: input.text
    });
    return null;
  };

  openModal = async (input: { botToken: string; triggerId: string; view: Record<string, unknown> }) => {
    const refusal = this.refusals.get(input.triggerId);
    if (refusal) return { refused: refusal };
    this.modals.push({ botToken: input.botToken, triggerId: input.triggerId, view: input.view });
    return { viewId: `V${this.modals.length}` };
  };

  updateModal = async (input: { botToken: string; viewId: string; view: Record<string, unknown> }) => {
    const refusal = this.refusals.get(input.viewId);
    if (refusal) return refusal;
    this.modalUpdates.push(input);
    return null;
  };
}
