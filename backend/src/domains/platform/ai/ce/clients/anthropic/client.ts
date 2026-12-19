import { isAxiosError } from "axios";

import {
  AnthropicClient,
  anthropicErrorMessage,
  TAnthropicConnection,
  TAnthropicMessageRequest,
  TAnthropicMessageResponse
} from "@app/domains/platform/app-connections/ce/module";

import { TAiModelCallError, TAiModelClient } from "../../services/dependencies";

// The org's model through App Connections' Anthropic client, which also validates the connection there.
export class AnthropicModelClient implements TAiModelClient {
  // eslint-disable-next-line class-methods-use-this
  listModels(connection: TAnthropicConnection): Promise<{ id: string }[]> {
    return new AnthropicClient(connection).listModels();
  }

  // eslint-disable-next-line class-methods-use-this
  createMessage(
    connection: TAnthropicConnection,
    body: TAnthropicMessageRequest,
    options: { signal?: AbortSignal; timeoutMs: number }
  ): Promise<TAnthropicMessageResponse> {
    return new AnthropicClient(connection).createMessage(body, options);
  }

  // eslint-disable-next-line class-methods-use-this
  describeError(error: unknown): TAiModelCallError {
    return {
      message: anthropicErrorMessage(error),
      code: isAxiosError(error) ? error.code : undefined,
      status: isAxiosError(error) ? error.response?.status : undefined
    };
  }
}
