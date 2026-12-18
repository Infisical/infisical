import type {
  TAnthropicConnection,
  TAnthropicMessageRequest,
  TAnthropicMessageResponse
} from "@app/domains/platform/app-connections/ce/module";

import { TAiModelCallError, TAiModelClient } from "../services/dependencies";

// Answers the queued responses in order; a queued Error is thrown. Lists the models the test set.
export class FakeAiModelClient implements TAiModelClient {
  readonly messages: { connectionId: string; body: TAnthropicMessageRequest; timeoutMs: number }[] = [];

  readonly modelListings: string[] = [];

  private modelIds: string[] = [];

  private listModelsError: Error | null = null;

  private readonly responses: (TAnthropicMessageResponse | Error)[] = [];

  offerModels(...modelIds: string[]): this {
    this.modelIds = modelIds;
    return this;
  }

  failListModels(error: Error): this {
    this.listModelsError = error;
    return this;
  }

  respond(...responses: (TAnthropicMessageResponse | Error)[]): this {
    this.responses.push(...responses);
    return this;
  }

  async listModels(connection: TAnthropicConnection): Promise<{ id: string }[]> {
    this.modelListings.push(connection.id);
    if (this.listModelsError) throw this.listModelsError;
    return this.modelIds.map((id) => ({ id }));
  }

  async createMessage(
    connection: TAnthropicConnection,
    body: TAnthropicMessageRequest,
    { timeoutMs }: { signal?: AbortSignal; timeoutMs: number }
  ): Promise<TAnthropicMessageResponse> {
    this.messages.push({ connectionId: connection.id, body, timeoutMs });
    const next = this.responses.shift();
    if (!next) throw new Error("No response queued");
    if (next instanceof Error) throw next;
    return next;
  }

  // eslint-disable-next-line class-methods-use-this
  describeError(error: unknown): TAiModelCallError {
    return { message: error instanceof Error ? error.message : "Couldn't reach Anthropic" };
  }
}
