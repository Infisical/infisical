import type {
  TAnthropicContentBlock,
  TAnthropicMessageRequest,
  TAnthropicMessageResponse
} from "@app/domains/platform/app-connections/ce/module";

// How the judge and structured output reach the model: one message call, and the message a user sees for a failed one.
export type TAiModelCall = {
  sendMessage: (body: TAnthropicMessageRequest) => Promise<TAnthropicMessageResponse>;
  describeError: (error: unknown) => string;
};

export type TAiToolUseBlock = Extract<TAnthropicContentBlock, { type: "tool_use" }>;

export const toolUseBlocks = (response: TAnthropicMessageResponse): TAiToolUseBlock[] =>
  (response.content ?? []).filter((block): block is TAiToolUseBlock => block.type === "tool_use");
