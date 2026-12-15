import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { DopplerConnectionMethod } from "../../models/providers/doppler/doppler-connection-enums";
import {
  TDopplerConfig,
  TDopplerConnectionConfig,
  TDopplerEnvironment,
  TDopplerProject,
  TDopplerSecret
} from "../../models/providers/doppler/doppler-connection-types";

const DOPPLER_API_URL = "https://api.doppler.com";

export const dopplerConnectionOption = () => {
  return {
    name: "Doppler" as const,
    app: AppConnectionProvider.Doppler as const,
    methods: Object.values(DopplerConnectionMethod) as [DopplerConnectionMethod.ApiToken]
  };
};

/** Talks to the Doppler API with one connection's API token. */
export class DopplerClient {
  constructor(private readonly connection: Pick<TDopplerConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection;

    try {
      await request.get(`${DOPPLER_API_URL}/v3/me`, {
        headers: {
          Authorization: `Bearer ${inputCredentials.apiToken}`
        }
      });
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        const responseData = error.response?.data as { messages?: string[] } | undefined;
        throw new RuleViolationError({
          message: `Failed to validate Doppler credentials: ${responseData?.messages?.join(", ") || error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to validate Doppler connection: verify credentials"
      });
    }

    return inputCredentials;
  }

  async listProjects(): Promise<TDopplerProject[]> {
    const {
      credentials: { apiToken }
    } = this.connection;

    const projects: TDopplerProject[] = [];
    let page = 1;
    const perPage = 50;
    const maxPages = 20;
    let hasMore = true;

    while (hasMore && page <= maxPages) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request.get<{ projects: TDopplerProject[]; page: number }>(`${DOPPLER_API_URL}/v3/projects`, {
        params: { page, per_page: perPage },
        headers: { Authorization: `Bearer ${apiToken}` }
      });

      projects.push(...res.data.projects);

      if (res.data.projects.length < perPage) {
        hasMore = false;
      } else {
        page += 1;
      }
    }

    return projects;
  }

  async listEnvironments(projectSlug: string): Promise<TDopplerEnvironment[]> {
    const {
      credentials: { apiToken }
    } = this.connection;

    const environments: TDopplerEnvironment[] = [];
    let page = 1;
    const perPage = 50;
    const maxPages = 20;
    let hasMore = true;

    while (hasMore && page <= maxPages) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request.get<{ environments: TDopplerEnvironment[] }>(`${DOPPLER_API_URL}/v3/environments`, {
        params: { project: projectSlug, page, per_page: perPage },
        headers: { Authorization: `Bearer ${apiToken}` }
      });

      environments.push(...res.data.environments);

      if (res.data.environments.length < perPage) {
        hasMore = false;
      } else {
        page += 1;
      }
    }

    return environments;
  }

  async listConfigs(projectSlug: string): Promise<TDopplerConfig[]> {
    const {
      credentials: { apiToken }
    } = this.connection;

    const configs: TDopplerConfig[] = [];
    let page = 1;
    const perPage = 50;
    const maxPages = 20;
    let hasMore = true;

    while (hasMore && page <= maxPages) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request.get<{ configs: TDopplerConfig[] }>(`${DOPPLER_API_URL}/v3/configs`, {
        params: { project: projectSlug, page, per_page: perPage },
        headers: { Authorization: `Bearer ${apiToken}` }
      });

      configs.push(...res.data.configs);

      if (res.data.configs.length < perPage) {
        hasMore = false;
      } else {
        page += 1;
      }
    }

    return configs;
  }

  async getSecrets(projectSlug: string, environmentSlug: string): Promise<Record<string, string>> {
    const {
      credentials: { apiToken }
    } = this.connection;

    const res = await request.get<{ secrets: Record<string, TDopplerSecret> }>(
      `${DOPPLER_API_URL}/v3/configs/config/secrets`,
      {
        params: {
          project: projectSlug,
          config: environmentSlug,
          include_dynamic_secrets: false,
          include_managed_secrets: false
        },
        headers: { Authorization: `Bearer ${apiToken}` }
      }
    );

    return Object.fromEntries(
      Object.entries(res.data.secrets)
        .filter(([, v]) => v.raw !== null)
        .map(([k, v]) => [k, v.raw as string])
    );
  }
}
