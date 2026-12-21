import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  AnthropicConnectionSchema,
  ValidateAnthropicConnectionCredentialsSchema
} from "./anthropic-connection-schemas";

export type TAnthropicConnection = z.infer<typeof AnthropicConnectionSchema>;

export type TAnthropicConnectionInput = z.infer<typeof ValidateAnthropicConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Anthropic;
  };

export type TValidateAnthropicConnectionCredentialsSchema = typeof ValidateAnthropicConnectionCredentialsSchema;

export type TAnthropicConnectionConfig = DiscriminativePick<
  TAnthropicConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TAnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export type TAnthropicMessage = {
  role: "user" | "assistant";
  content: string | TAnthropicContentBlock[];
};

export type TAnthropicTool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};

export type TAnthropicMessageRequest = {
  model: string;
  max_tokens: number;
  system?: string | { type: "text"; text: string; cache_control?: { type: "ephemeral" } }[];
  messages: TAnthropicMessage[];
  tools?: TAnthropicTool[];
  tool_choice?: { type: "auto" } | { type: "any" } | { type: "tool"; name: string };
};

export type TAnthropicMessageResponse = {
  id: string;
  model: string;
  stop_reason: string | null;
  content: TAnthropicContentBlock[];
};
