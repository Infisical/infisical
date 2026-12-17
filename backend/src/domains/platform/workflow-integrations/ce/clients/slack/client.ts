/* eslint-disable class-methods-use-this */
import type { IncomingMessage, ServerResponse } from "node:http";

import { InstallProvider } from "@slack/oauth";
import { WebClient } from "@slack/web-api";

import { logger } from "@app/lib/logger";

import { TSlackMessage } from "../../models/chat-message";
import { ChatPostFailure } from "../../models/enums";
import {
  TChatPostLimits,
  TChatPostRefusal,
  TSlackPostResult,
  TSlackAppCredentials,
  TSlackChannel,
  TSlackClient,
  TSlackOAuthInstall
} from "../../services/dependencies";
import { toChatPostRefusal } from "./errors";

const CHANNEL_LIST_MAX_PAGES = 50;
const CHANNEL_LIST_TIMEOUT_MS = 10 * 1000;

// Without limits the SDK's defaults apply; with them a rate-limited call fails at once instead of waiting.
const webClient = (botToken: string, limits?: TChatPostLimits) =>
  limits
    ? new WebClient(botToken, {
        timeout: limits.timeoutMs,
        retryConfig: { retries: limits.retries, maxRetryTime: limits.timeoutMs },
        rejectRateLimitedCalls: true
      })
    : new WebClient(botToken);

export class SlackClient implements TSlackClient {
  constructor(private readonly stateSecret: string) {}

  generateInstallUrl(input: {
    credentials: TSlackAppCredentials;
    scopes: string[];
    metadata: string;
    redirectUri: string;
  }) {
    const installer = this.buildInstaller(input.credentials, async () => {});
    return installer.generateInstallUrl({
      scopes: input.scopes,
      metadata: input.metadata,
      redirectUri: input.redirectUri
    });
  }

  async handleOAuthCallback(input: {
    credentials: TSlackAppCredentials;
    request: IncomingMessage;
    response: ServerResponse;
    onInstall(install: TSlackOAuthInstall): Promise<void>;
    onSuccess(metadata: string | undefined): Promise<void>;
    onFailure(): Promise<void>;
  }) {
    const installer = this.buildInstaller(input.credentials, (install) => input.onInstall(install));
    await installer.handleCallback(input.request, input.response, {
      failureAsync: async () => {
        await input.onFailure();
      },
      successAsync: async (installation) => {
        await input.onSuccess(installation.metadata);
      }
    });
  }

  async listChannels(botToken: string): Promise<TSlackChannel[]> {
    const channels: TSlackChannel[] = [];

    // The SDK's default retry policy waits out rate limits for up to half an hour, which would hang the request.
    const client = new WebClient(botToken, {
      timeout: CHANNEL_LIST_TIMEOUT_MS,
      retryConfig: { retries: 2, maxRetryTime: CHANNEL_LIST_TIMEOUT_MS },
      rejectRateLimitedCalls: true
    });
    let cursor: string | undefined;
    let page = 0;

    do {
      page += 1;
      // eslint-disable-next-line no-await-in-loop
      const response = await client.conversations.list({
        cursor,
        limit: 1000,
        types: "public_channel,private_channel"
      });

      response.channels?.forEach((channel) =>
        channels.push({
          name: channel.name_normalized as string,
          id: channel.id as string,
          isArchived: Boolean(channel.is_archived)
        })
      );

      cursor = response.response_metadata?.next_cursor || undefined;
    } while (cursor && page < CHANNEL_LIST_MAX_PAGES);

    if (cursor) {
      logger.warn(
        `Slack channel listing stopped after ${CHANNEL_LIST_MAX_PAGES} pages; returning the first ${channels.length} channels`
      );
    }

    return channels;
  }

  async postMessage(input: {
    botToken: string;
    channelId: string;
    message: TSlackMessage;
    threadId?: string;
    limits?: TChatPostLimits;
  }): Promise<TSlackPostResult> {
    const client = webClient(input.botToken, input.limits);
    try {
      const posted = await client.chat.postMessage({
        channel: input.channelId,
        thread_ts: input.threadId,
        text: input.message.text,
        blocks: input.message.blocks as never,
        attachments: input.message.attachments as never
      });
      return { posted: { channelId: posted.channel ?? input.channelId, messageId: posted.ts } };
    } catch (err) {
      return { refused: toChatPostRefusal(err) };
    }
  }

  async updateMessage(input: {
    botToken: string;
    channelId: string;
    messageId: string;
    message: TSlackMessage;
    limits?: TChatPostLimits;
  }): Promise<TChatPostRefusal | null> {
    const client = webClient(input.botToken, input.limits);
    try {
      await client.chat.update({
        channel: input.channelId,
        ts: input.messageId,
        text: input.message.text,
        blocks: input.message.blocks as never,
        attachments: input.message.attachments as never
      });
      return null;
    } catch (err) {
      return toChatPostRefusal(err);
    }
  }

  async lookupUserByEmail(input: {
    botToken: string;
    email: string;
    limits?: TChatPostLimits;
  }): Promise<{ slackUserId: string | null } | { refused: TChatPostRefusal }> {
    const client = webClient(input.botToken, input.limits);
    try {
      const { user } = await client.users.lookupByEmail({ email: input.email });
      if (!user?.id || user.deleted || user.is_bot) return { slackUserId: null };
      // Guests and unconfirmed emails don't prove the account belongs to the person with that email.
      if (user.is_restricted || user.is_ultra_restricted || user.is_email_confirmed !== true) {
        return { slackUserId: null };
      }
      return { slackUserId: user.id };
    } catch (err) {
      const refused = toChatPostRefusal(err);
      return refused.providerError === "users_not_found" ? { slackUserId: null } : { refused };
    }
  }

  async findUserEmail(input: {
    botToken: string;
    slackUserId: string;
    limits?: TChatPostLimits;
  }): Promise<{ email: string | null } | { refused: TChatPostRefusal }> {
    const client = webClient(input.botToken, input.limits);
    try {
      const { user } = await client.users.info({ user: input.slackUserId });
      if (!user?.id || user.deleted || user.is_bot) return { email: null };
      // Guests and unconfirmed emails don't prove the account belongs to the person with that email.
      if (user.is_restricted || user.is_ultra_restricted || user.is_email_confirmed !== true) {
        return { email: null };
      }
      return { email: user.profile?.email || null };
    } catch (err) {
      const refused = toChatPostRefusal(err);
      return refused.providerError === "user_not_found" ? { email: null } : { refused };
    }
  }

  async openDirectMessage(input: {
    botToken: string;
    slackUserId: string;
    limits?: TChatPostLimits;
  }): Promise<{ channelId: string } | { refused: TChatPostRefusal }> {
    const client = webClient(input.botToken, input.limits);
    try {
      const opened = await client.conversations.open({ users: input.slackUserId });
      const channelId = opened.channel?.id;
      return channelId ? { channelId } : { refused: { failure: ChatPostFailure.ChannelNotFound } };
    } catch (err) {
      return { refused: toChatPostRefusal(err) };
    }
  }

  async postEphemeral(input: {
    botToken: string;
    channelId: string;
    slackUserId: string;
    text: string;
    limits?: TChatPostLimits;
  }): Promise<TChatPostRefusal | null> {
    const client = webClient(input.botToken, input.limits);
    try {
      await client.chat.postEphemeral({ channel: input.channelId, user: input.slackUserId, text: input.text });
      return null;
    } catch (err) {
      return toChatPostRefusal(err);
    }
  }

  async openModal(input: {
    botToken: string;
    triggerId: string;
    view: Record<string, unknown>;
    limits?: TChatPostLimits;
  }): Promise<{ viewId: string | null } | { refused: TChatPostRefusal }> {
    const client = webClient(input.botToken, input.limits);
    try {
      const opened = await client.views.open({ trigger_id: input.triggerId, view: input.view as never });
      return { viewId: opened.view?.id ?? null };
    } catch (err) {
      return { refused: toChatPostRefusal(err) };
    }
  }

  async updateModal(input: {
    botToken: string;
    viewId: string;
    view: Record<string, unknown>;
    limits?: TChatPostLimits;
  }): Promise<TChatPostRefusal | null> {
    const client = webClient(input.botToken, input.limits);
    try {
      await client.views.update({ view_id: input.viewId, view: input.view as never });
      return null;
    } catch (err) {
      return toChatPostRefusal(err);
    }
  }

  private buildInstaller(credentials: TSlackAppCredentials, onInstall: (install: TSlackOAuthInstall) => Promise<void>) {
    return new InstallProvider({
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      stateSecret: this.stateSecret,
      legacyStateVerification: true,
      installationStore: {
        storeInstallation: async (installation) => {
          await onInstall({
            isEnterpriseInstall: Boolean(installation.isEnterpriseInstall && installation.enterprise?.id),
            metadata: installation.metadata,
            teamId: installation.team?.id || "",
            teamName: installation.team?.name || "",
            slackUserId: installation.user.id,
            slackAppId: installation.appId || "",
            botAccessToken: installation.bot?.token || "",
            slackBotId: installation.bot?.id || "",
            slackBotUserId: installation.bot?.userId || "",
            botScopes: installation.bot?.scopes ?? []
          });
        },
        // Only used when listening for Slack events, which this app does not.
        fetchInstallation: () => {
          return {} as never;
        },
        deleteInstallation: () => {
          return {} as never;
        }
      }
    });
  }
}
