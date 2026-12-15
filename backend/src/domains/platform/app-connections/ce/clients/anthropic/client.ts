import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { AnthropicConnectionMethod } from "../../models/providers/anthropic/anthropic-connection-enums";
import {
  TAnthropicConnectionConfig,
  TAnthropicMessageRequest,
  TAnthropicMessageResponse
} from "../../models/providers/anthropic/anthropic-connection-types";

export const ANTHROPIC_API_BASE_URL = "https://api.anthropic.com/v1";
const ANTHROPIC_API_VERSION = "2023-06-01";
const ANTHROPIC_MODELS_PAGE_SIZE = 1000;
const ANTHROPIC_MODELS_MAX_PAGES = 5;

export const anthropicConnectionOption = () => {
  return {
    name: "Anthropic" as const,
    app: AppConnectionProvider.Anthropic as const,
    methods: Object.values(AnthropicConnectionMethod) as [AnthropicConnectionMethod.ApiKey]
  };
};

// "Claude Opus 4.5" and "Claude 3.5 Sonnet" both belong to "Claude Opus" / "Claude Sonnet"
const getAnthropicModelFamily = (displayName: string) =>
  displayName
    .split(" ")
    .filter((word) => word && ![...word].some((char) => char >= "0" && char <= "9"))
    .join(" ") || null;

/** Talks to the Anthropic API with one connection's API key. */
export class AnthropicClient {
  constructor(private readonly connection: Pick<TAnthropicConnectionConfig, "credentials">) {}

  private get headers() {
    return {
      "x-api-key": this.connection.credentials.apiKey,
      "anthropic-version": ANTHROPIC_API_VERSION
    };
  }

  async validateCredentials() {
    try {
      await request.get(`${ANTHROPIC_API_BASE_URL}/models`, {
        headers: this.headers,
        validateStatus: (status) => status === 200
      });
    } catch {
      throw new AuthenticationRefusedError({
        message: "Unable to validate connection: invalid API key"
      });
    }

    return this.connection.credentials;
  }

  async listModels() {
    const models: { id: string; displayName: string; family: string | null; createdAt: string | null }[] = [];
    let afterId: string | undefined;
    let hasMore = true;
    let page = 0;

    while (hasMore && page < ANTHROPIC_MODELS_MAX_PAGES) {
      // eslint-disable-next-line no-await-in-loop
      const { data } = await request.get<{
        data?: { id: string; display_name?: string; created_at?: string }[];
        has_more?: boolean;
        last_id?: string | null;
      }>(`${ANTHROPIC_API_BASE_URL}/models`, {
        headers: this.headers,
        params: { limit: ANTHROPIC_MODELS_PAGE_SIZE, after_id: afterId }
      });

      (data?.data ?? []).forEach((model) =>
        models.push({
          id: model.id,
          displayName: model.display_name || model.id,
          family: model.display_name ? getAnthropicModelFamily(model.display_name) : null,
          createdAt: model.created_at ?? null
        })
      );
      hasMore = Boolean(data?.has_more && data.last_id);
      afterId = data?.last_id ?? undefined;
      page += 1;
    }

    if (hasMore) logger.warn(`Anthropic model list truncated after ${ANTHROPIC_MODELS_MAX_PAGES} pages`);

    return models;
  }

  async createMessage(
    body: TAnthropicMessageRequest,
    { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs: number }
  ) {
    const { data } = await request.post<TAnthropicMessageResponse>(`${ANTHROPIC_API_BASE_URL}/messages`, body, {
      headers: this.headers,
      timeout: timeoutMs,
      signal
    });
    return data;
  }
}
