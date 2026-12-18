import type {
  TAnthropicConnection,
  TAnthropicMessageRequest,
  TAnthropicMessageResponse
} from "@app/domains/platform/app-connections/ce/module";

// A failed model call, for the warn log and the message a user sees.
export type TAiModelCallError = { message: string; code?: string; status?: number };

// The org's model, reached through its Anthropic connection.
export type TAiModelClient = {
  listModels(connection: TAnthropicConnection): Promise<{ id: string }[]>;
  createMessage(
    connection: TAnthropicConnection,
    body: TAnthropicMessageRequest,
    options: { signal?: AbortSignal; timeoutMs: number }
  ): Promise<TAnthropicMessageResponse>;
  describeError(error: unknown): TAiModelCallError;
};
