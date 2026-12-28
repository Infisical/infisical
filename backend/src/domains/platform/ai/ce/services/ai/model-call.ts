import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import type {
  TAnthropicContentBlock,
  TAnthropicMessageRequest,
  TAnthropicMessageResponse
} from "@app/domains/platform/app-connections/ce/module";

export type TAiModelCall = {
  sendMessage: (body: TAnthropicMessageRequest) => Promise<TAnthropicMessageResponse>;
  // Returns the message the user sees.
  describeError: (error: unknown) => string;
};

export type TAiToolUseBlock = Extract<TAnthropicContentBlock, { type: "tool_use" }>;

export const toAiToolInputSchema = (schema: z.AnyZodObject) => {
  const jsonSchema = zodToJsonSchema(schema, { target: "jsonSchema7", $refStrategy: "none" }) as Record<
    string,
    unknown
  >;
  delete jsonSchema.$schema;
  return jsonSchema;
};

export const toolUseBlocks = (response: TAnthropicMessageResponse): TAiToolUseBlock[] =>
  (response.content ?? []).filter((block): block is TAiToolUseBlock => block.type === "tool_use");
