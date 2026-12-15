import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TriggerDevConnectionMethod } from "../../models/providers/trigger-dev/trigger-dev-connection-enums";
import {
  TTriggerDevConnection,
  TTriggerDevConnectionConfig,
  TTriggerDevEnvironment,
  TTriggerDevProject
} from "../../models/providers/trigger-dev/trigger-dev-connection-types";

type TTriggerDevApiEnvironment = {
  id: string;
  slug: string;
  type: string;
};

type TTriggerDevApiProject = {
  id: string;
  externalRef: string;
  name: string;
  slug: string;
  organization: {
    id: string;
    title: string;
    slug: string;
  };
};

export const triggerDevConnectionOption = () => {
  return {
    name: "Trigger.dev" as const,
    app: AppConnectionProvider.TriggerDev as const,
    methods: Object.values(TriggerDevConnectionMethod) as [TriggerDevConnectionMethod.ApiKey]
  };
};

/** Talks to Trigger.dev (cloud or self-hosted) with one connection's API key. */
export class TriggerDevClient {
  constructor(private readonly connection: Pick<TTriggerDevConnectionConfig | TTriggerDevConnection, "credentials">) {}

  async getInstanceUrl() {
    const instanceUrl = this.connection.credentials.instanceUrl
      ? removeTrailingSlash(this.connection.credentials.instanceUrl)
      : IntegrationUrls.TRIGGER_DEV_API_URL;

    await blockLocalAndPrivateIpAddresses(instanceUrl);

    return instanceUrl;
  }

  async validateCredentials() {
    const instanceUrl = await this.getInstanceUrl();
    const { apiKey } = this.connection.credentials;

    try {
      await safeRequest.get(`${instanceUrl}/api/v1/projects`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json"
        }
      });
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    return this.connection.credentials;
  }

  async listProjects(): Promise<TTriggerDevProject[]> {
    const instanceUrl = await this.getInstanceUrl();
    const { apiKey } = this.connection.credentials;

    const { data } = await safeRequest.get<TTriggerDevApiProject[]>(`${instanceUrl}/api/v1/projects`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json"
      }
    });

    // externalRef (proj_...) is the project reference used by the env-vars API, so use it as the value.
    // The PAT can span multiple organizations, so include the org (with slug) to disambiguate
    // identically-named projects and organizations.
    return data.map((project) => ({
      id: project.externalRef,
      name: project.name,
      organization: {
        id: project.organization.id,
        name: project.organization.title,
        slug: project.organization.slug
      }
    }));
  }

  async listEnvironments(projectRef: string): Promise<TTriggerDevEnvironment[]> {
    const instanceUrl = await this.getInstanceUrl();
    const { apiKey } = this.connection.credentials;

    // Returns only the parent environments the token can access (dev is scoped to the
    // token owner); preview branch children are excluded since syncs target the parent.
    const { data } = await safeRequest.get<TTriggerDevApiEnvironment[]>(
      `${instanceUrl}/api/v1/projects/${encodeURIComponent(projectRef)}/environments`,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json"
        }
      }
    );

    return data.map((environment) => ({
      id: environment.id,
      slug: environment.slug,
      type: environment.type
    }));
  }
}
