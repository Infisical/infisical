import type {
  TAnthropicConnection,
  TAnthropicMessageRequest,
  TAnthropicMessageResponse
} from "@app/domains/platform/app-connections/ce/module";

// What gets logged about a failed call. message is also shown to the user.
export type TAiModelCallError = { message: string; code?: string; status?: number };

export type TAiModelClient = {
  listModels(connection: TAnthropicConnection): Promise<{ id: string }[]>;
  createMessage(
    connection: TAnthropicConnection,
    body: TAnthropicMessageRequest,
    options: { signal?: AbortSignal; timeoutMs: number }
  ): Promise<TAnthropicMessageResponse>;
  describeError(error: unknown): TAiModelCallError;
};
