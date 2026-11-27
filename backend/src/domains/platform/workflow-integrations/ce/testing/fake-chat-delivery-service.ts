import {
  TChatDeliveryService,
  TChatPostResult,
  TChatUpdateResult,
  TPostChatMessageInput,
  TUpdateChatMessageInput
} from "../services/chat-delivery/service";
import { TChatPostRefusal } from "../services/dependencies";

// For products that post through Workflow Integrations: records each post and answers like the real service, every
// channel delivered unless the test refused it or named the integration missing.
export class FakeChatDeliveryService implements TChatDeliveryService {
  readonly posts: TPostChatMessageInput[] = [];

  readonly updates: TUpdateChatMessageInput[] = [];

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
}
