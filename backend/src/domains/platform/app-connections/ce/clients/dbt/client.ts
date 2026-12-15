import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { DbtConnectionMethod } from "../../models/providers/dbt/dbt-connection-constants";
import { TDbtConnectionConfig, TDbtListProjectsResponse } from "../../models/providers/dbt/dbt-connection-types";
import { dbtErrorMessage } from "./errors";

export const dbtConnectionOption = () => {
  return {
    name: "DBT" as const,
    app: AppConnectionProvider.Dbt as const,
    methods: Object.values(DbtConnectionMethod)
  };
};

/** Talks to a dbt Cloud account with one connection's API token. */
export class DbtClient {
  constructor(private readonly connection: Pick<TDbtConnectionConfig, "credentials">) {}

  async resolveBaseUrl(): Promise<string> {
    const { instanceUrl } = this.connection.credentials;
    let hostname: string;
    try {
      const urlString = instanceUrl.includes("://") ? instanceUrl : `https://${instanceUrl}`;
      const url = new URL(urlString);
      hostname = url.hostname;
    } catch {
      throw new RuleViolationError({ message: `Invalid DBT instance URL: ${instanceUrl}` });
    }

    const baseUrl = `https://${hostname}`;
    await blockLocalAndPrivateIpAddresses(baseUrl);

    return baseUrl;
  }

  async retrieveAccount() {
    const { credentials } = this.connection;

    const dbtUrl = await this.resolveBaseUrl();

    await safeRequest.get(`${dbtUrl}/api/v2/accounts/${credentials.accountId}/`, {
      headers: {
        Authorization: `Bearer ${credentials.apiToken}`
      }
    });
  }

  async validateCredentials() {
    try {
      // there's no explicit way of checking a tokens permissions,
      // so we're just checking to see if we're able to retrieve the configured account using the configured api token
      await this.retrieveAccount();
    } catch (error: unknown) {
      if (isBadRequestError(error)) {
        throw error;
      }

      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }

      throw new RuleViolationError({
        message: "Unable to validate connection - verify credentials"
      });
    }

    return this.connection.credentials;
  }

  async listProjects() {
    try {
      const { credentials } = this.connection;

      const dbtUrl = await this.resolveBaseUrl();

      const res = await safeRequest.get<TDbtListProjectsResponse>(
        `${dbtUrl}/api/v3/accounts/${credentials.accountId}/projects`,
        {
          headers: {
            Authorization: `Bearer ${credentials.apiToken}`
          }
        }
      );

      return res.data.data.map((project) => ({
        id: project.id,
        name: project.name,
        description: project.description || "",
        createdAt: project.created_at,
        updatedAt: project.updated_at
      }));
    } catch (error: unknown) {
      if (isBadRequestError(error)) {
        throw error;
      }

      logger.error(error, "Failed to list DBT projects");

      if (error instanceof AxiosError) {
        const errorMessage = dbtErrorMessage(error);
        if (errorMessage) {
          throw new RuleViolationError({
            message: `Failed to list projects: ${errorMessage}`
          });
        }

        throw new RuleViolationError({
          message: `Failed to list projects: ${error.message || "Unknown error"}`
        });
      }

      throw new RuleViolationError({
        message: "Unable to list projects"
      });
    }
  }
}
