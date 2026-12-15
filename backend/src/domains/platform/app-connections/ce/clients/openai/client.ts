import { AxiosError } from "axios";

import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { OpenAIConnectionMethod } from "../../models/providers/openai/openai-connection-enums";
import {
  TOpenAIConnectionConfig,
  TOpenAIListProjectsResponse,
  TOpenAIProject
} from "../../models/providers/openai/openai-connection-types";

export const OPENAI_API_BASE_URL = "https://api.openai.com/v1";

export const openAIConnectionOption = () => {
  return {
    name: "OpenAI" as const,
    app: AppConnectionProvider.OpenAI as const,
    methods: Object.values(OpenAIConnectionMethod) as [OpenAIConnectionMethod.ApiKey]
  };
};

/** Talks to the OpenAI Administration API with one connection's admin API key. */
export class OpenAIClient {
  constructor(private readonly connection: Pick<TOpenAIConnectionConfig, "credentials">) {}

  /**
   * Verifies an OpenAI admin API key by listing admin API keys (requires a valid admin key).
   * Resolves on a 200 and throws the underlying request error otherwise, so callers can wrap
   * it in their own domain-specific error.
   */
  async verifyAdminApiKey() {
    return request.get(`${OPENAI_API_BASE_URL}/organization/admin_api_keys?limit=1`, {
      headers: {
        Authorization: `Bearer ${this.connection.credentials.apiKey}`,
        "Content-Type": "application/json"
      },
      validateStatus: (status) => status === 200
    });
  }

  async listProjects(): Promise<Pick<TOpenAIProject, "id" | "name">[]> {
    const { apiKey } = this.connection.credentials;
    const PAGE_SIZE = 100;
    const MAX_PAGES = 50;

    const projects: TOpenAIProject[] = [];

    try {
      let after: string | undefined;

      for (let page = 0; page < MAX_PAGES; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { data } = await request.get<TOpenAIListProjectsResponse>(
          `${OPENAI_API_BASE_URL}/organization/projects`,
          {
            params: { limit: PAGE_SIZE, ...(after ? { after } : {}) },
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json"
            }
          }
        );

        projects.push(...(data.data ?? []).filter((project) => project.status === "active"));

        if (!data.has_more) break;
        after = data.last_id;
      }
    } catch (error: unknown) {
      throw new RuleViolationError({
        message: `Failed to list OpenAI projects: ${error instanceof AxiosError ? error.message : "Unknown error"}`
      });
    }

    return projects.map(({ id, name }) => ({ id, name }));
  }

  async validateCredentials() {
    try {
      await this.verifyAdminApiKey();
    } catch (error: unknown) {
      throw new AuthenticationRefusedError({
        message: "Unable to validate connection: invalid API key or insufficient permissions"
      });
    }

    return this.connection.credentials;
  }
}
