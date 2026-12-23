import { ChatMessage } from "../models/chat-message";
import { SlackDirectMessageReadiness } from "../models/enums";
import {
  TChatDeliveryService,
  TChatPostResult,
  TChatUpdateResult,
  TPostChatMessageInput,
  TSlackActionResult,
  TSlackDirectMessageInput,
  TSlackDirectMessageResult,
  TSlackModalResult,
  TSlackUserDirectMessageResult,
  TSlackUserEmailResult,
  TSlackUserLookupResult,
  TUpdateChatMessageInput
} from "../services/chat-delivery/service";
import { TChatPostRefusal } from "../services/dependencies";

// For products that post through Workflow Integrations: records each post and answers like the real service, every
// channel delivered unless the test refused it or named the integration missing.
export class FakeChatDeliveryService implements TChatDeliveryService {
  readonly posts: TPostChatMessageInput[] = [];

  readonly updates: TUpdateChatMessageInput[] = [];

  readonly directMessages: (TSlackDirectMessageInput & { slackUserId: string; channelId: string })[] = [];

  readonly ephemerals: {
    orgId: string;
    integrationId: string;
    channelId: string;
    slackUserId: string;
    text: string;
  }[] = [];

  readonly modals: { orgId: string; integrationId: string; triggerId: string; view: Record<string, unknown> }[] = [];

  readonly modalUpdates: { orgId: string; integrationId: string; viewId: string; view: Record<string, unknown> }[] = [];

  readonly userDirectMessages: {
    orgId: string;
    integrationId: string;
    slackUserId: string;
    message: ChatMessage;
    threadMessageId?: string;
    channelId: string;
    messageId: string;
  }[] = [];

  readonly lookups: { orgId: string; integrationId: string; email: string }[] = [];

  // Slack workspace members by email; an email not listed has no Slack user.
  private readonly slackUserIdsByEmail = new Map<string, string>();

  private readiness = SlackDirectMessageReadiness.Ready;

  private lookupRefusal: TChatPostRefusal | null = null;

  private nextMessageId = 1700000000;

  private readonly refusals = new Map<string, TChatPostRefusal>();

  private readonly missing = new Set<string>();

  refuse = (channelId: string, refusal: TChatPostRefusal) => {
    this.refusals.set(channelId, refusal);
    return this;
  };

  markMissing = (integrationId: string) => {
    this.missing.add(integrationId);
    return this;
  };

  addSlackMember = (email: string, slackUserId: string) => {
    this.slackUserIdsByEmail.set(email, slackUserId);
    return this;
  };

  setSlackDirectMessageReadiness = (readiness: SlackDirectMessageReadiness) => {
    this.readiness = readiness;
    return this;
  };

  // Every lookup and DM is refused this way, such as a revoked token.
  refuseSlackLookups = (refusal: TChatPostRefusal | null) => {
    this.lookupRefusal = refusal;
    return this;
  };

  post = async (input: TPostChatMessageInput): Promise<TChatPostResult> => {
    if (this.missing.has(input.integrationId)) return { integrationMissing: true };
    this.posts.push(input);
    return {
      integrationMissing: false,
      channels: input.channelIds.map((channelId) => {
        const refusal = this.refusals.get(channelId);
        if (refusal) return { channelId, delivered: false as const, ...refusal };
        this.nextMessageId += 1;
        return {
          channelId,
          delivered: true as const,
          message: { channelId, messageId: `${this.nextMessageId}.000100` }
        };
      })
    };
  };

  update = async (input: TUpdateChatMessageInput): Promise<TChatUpdateResult> => {
    if (this.missing.has(input.integrationId)) return { integrationMissing: true };
    const refusal = this.refusals.get(input.channelId);
    if (refusal) return { integrationMissing: false, updated: false, ...refusal };
    this.updates.push(input);
    return { integrationMissing: false, updated: true };
  };

  slackDirectMessageReadiness = async (input: { orgId: string; integrationId: string }) =>
    this.missing.has(input.integrationId) ? null : this.readiness;

  findSlackUserByEmail = async (input: {
    orgId: string;
    integrationId: string;
    email: string;
  }): Promise<TSlackUserLookupResult> => {
    if (this.missing.has(input.integrationId)) return { status: "integration-missing" };
    this.lookups.push({ orgId: input.orgId, integrationId: input.integrationId, email: input.email });
    if (this.lookupRefusal) return { status: "refused", refusal: this.lookupRefusal };
    const slackUserId = this.slackUserIdsByEmail.get(input.email);
    return slackUserId ? { status: "found", slackUserId } : { status: "not-found" };
  };

  sendSlackDirectMessage = async (input: TSlackDirectMessageInput): Promise<TSlackDirectMessageResult> => {
    if (this.missing.has(input.integrationId)) return { status: "integration-missing" };
    if (this.readiness !== SlackDirectMessageReadiness.Ready) return { status: "needs-reconnect" };
    if (this.lookupRefusal) return { status: "refused", refusal: this.lookupRefusal };
    const slackUserId = this.slackUserIdsByEmail.get(input.email);
    if (!slackUserId) return { status: "no-slack-user" };
    const channelId = `D${slackUserId}`;
    const refusal = this.refusals.get(channelId);
    if (refusal) return { status: "refused", refusal };
    this.directMessages.push({ ...input, slackUserId, channelId });
    this.nextMessageId += 1;
    return { status: "sent", slackUserId, message: { channelId, messageId: `${this.nextMessageId}.000100` } };
  };

  postSlackEphemeral = async (input: {
    orgId: string;
    integrationId: string;
    channelId: string;
    slackUserId: string;
    text: string;
  }): Promise<TSlackActionResult> => {
    if (this.missing.has(input.integrationId)) return { integrationMissing: true };
    this.ephemerals.push(input);
    return { integrationMissing: false, refusal: null };
  };

  openSlackModal = async (input: {
    orgId: string;
    integrationId: string;
    triggerId: string;
    view: Record<string, unknown>;
  }): Promise<TSlackModalResult> => {
    if (this.missing.has(input.integrationId)) return { integrationMissing: true };
    const refusal = this.refusals.get(input.triggerId);
    if (refusal) return { integrationMissing: false, refusal, viewId: null };
    this.modals.push(input);
    return { integrationMissing: false, refusal: null, viewId: `V${this.modals.length}` };
  };

  updateSlackModal = async (input: {
    orgId: string;
    integrationId: string;
    viewId: string;
    view: Record<string, unknown>;
  }): Promise<TSlackActionResult> => {
    if (this.missing.has(input.integrationId)) return { integrationMissing: true };
    const refusal = this.refusals.get(input.viewId);
    if (refusal) return { integrationMissing: false, refusal };
    this.modalUpdates.push(input);
    return { integrationMissing: false, refusal: null };
  };

  findSlackUserEmail = async (input: {
    orgId: string;
    integrationId: string;
    slackUserId: string;
  }): Promise<TSlackUserEmailResult> => {
    if (this.missing.has(input.integrationId)) return { status: "integration-missing" };
    if (this.lookupRefusal) return { status: "refused", refusal: this.lookupRefusal };
    const entry = [...this.slackUserIdsByEmail.entries()].find(([, slackUserId]) => slackUserId === input.slackUserId);
    return entry ? { status: "found", email: entry[0] } : { status: "not-found" };
  };

  sendSlackDirectMessageToUser = async (input: {
    orgId: string;
    integrationId: string;
    slackUserId: string;
    message: ChatMessage;
    threadMessageId?: string;
  }): Promise<TSlackUserDirectMessageResult> => {
    if (this.missing.has(input.integrationId)) return { status: "integration-missing" };
    if (this.readiness !== SlackDirectMessageReadiness.Ready) return { status: "needs-reconnect" };
    const channelId = `D${input.slackUserId}`;
    const refusal = this.refusals.get(channelId);
    if (refusal) return { status: "refused", refusal };
    this.nextMessageId += 1;
    const messageId = `${this.nextMessageId}.000100`;
    this.userDirectMessages.push({ ...input, channelId, messageId });
    return { status: "sent", message: { channelId, messageId } };
  };
}
