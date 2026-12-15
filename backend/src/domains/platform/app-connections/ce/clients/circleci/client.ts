import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { CircleCIConnectionMethod } from "../../models/providers/circleci/circleci-connection-enums";
import {
  TCircleCIConnectionConfig,
  TCircleCIOrganization,
  TCircleCIProject
} from "../../models/providers/circleci/circleci-connection-types";

type TCircleCICollaboration = {
  id?: string;
  name?: string;
  slug?: string;
  vcs_type?: string;
};

type TCircleCIProjectV1Response = {
  reponame: string;
  username: string;
  vcs_url: string;
};

export const circleCIConnectionOption = () => ({
  name: "CircleCI" as const,
  app: AppConnectionProvider.CircleCI as const,
  methods: Object.values(CircleCIConnectionMethod) as [CircleCIConnectionMethod.ApiToken]
});

/** Talks to the CircleCI API with one connection's API token and host. */
export class CircleCIClient {
  constructor(private readonly connection: Pick<TCircleCIConnectionConfig, "credentials">) {}

  async resolveApiUrl() {
    const rawHost = this.connection.credentials.host?.trim() || "circleci.com";

    let hostname: string;
    try {
      // add protocol if missing to make it parseable
      const urlString = rawHost.includes("://") ? rawHost : `https://${rawHost}`;
      const url = new URL(urlString);
      hostname = url.hostname;
    } catch {
      throw new RuleViolationError({ message: `Invalid CircleCI host: ${rawHost}` });
    }

    const baseUrl = `https://${hostname}`;
    await blockLocalAndPrivateIpAddresses(baseUrl);

    const apiUrl = `${baseUrl}/api`;

    return apiUrl;
  }

  async validateCredentials() {
    const { credentials } = this.connection;

    try {
      const apiUrl = await this.resolveApiUrl();

      // Validate the API token by calling the /me endpoint
      await safeRequest.get(`${apiUrl}/v2/me`, {
        headers: {
          "Circle-Token": credentials.apiToken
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

    return credentials;
  }

  async listOrganizations(): Promise<TCircleCIOrganization[]> {
    const { credentials } = this.connection;
    const { apiToken } = credentials;

    try {
      const apiUrl = await this.resolveApiUrl();

      // Fetch organizations the user has access to (same as legacy integration)
      const { data: collaborations } = await safeRequest.get<TCircleCICollaboration[]>(
        `${apiUrl}/v2/me/collaborations`,
        {
          headers: {
            "Circle-Token": apiToken,
            "Accept-Encoding": "application/json"
          }
        }
      );

      // Fetch all followed projects using the v1.1 API (same as legacy integration)
      const { data: allProjects } = await safeRequest.get<TCircleCIProjectV1Response[]>(`${apiUrl}/v1.1/projects`, {
        headers: {
          "Circle-Token": apiToken,
          "Accept-Encoding": "application/json"
        }
      });

      // Group projects by organization (username field maps to org name)
      const projectsByOrg = new Map<string, TCircleCIProject[]>();
      for (const project of allProjects) {
        const orgName = project.username;
        if (!projectsByOrg.has(orgName)) {
          projectsByOrg.set(orgName, []);
        }

        projectsByOrg.get(orgName)!.push({
          name: project.reponame,
          id: project.vcs_url.split("/").pop()!
        });
      }

      const organizations = collaborations
        .filter((org): org is TCircleCICollaboration & { name: string } => Boolean(org.name))
        .map((org) => ({
          name: org.name,
          projects: projectsByOrg.get(org.name) ?? []
        }));

      return organizations;
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to fetch CircleCI organizations: ${error.message || "Unknown error"}`
        });
      }
      throw error;
    }
  }
}
