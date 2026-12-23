/* eslint-disable no-await-in-loop */
import { isAxiosError } from "axios";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { causeOf } from "@app/lib/errors/guards";
import { TVercelBranches } from "@app/services/integration-auth/integration-auth-types";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { VercelConnectionMethod } from "../../models/providers/vercel/vercel-connection-enums";
import {
  TVercelConnectionConfig,
  VercelApp,
  VercelEnvironment,
  VercelOrgWithApps,
  VercelProject,
  VercelTeam,
  VercelUserResponse
} from "../../models/providers/vercel/vercel-connection-types";

const VERCEL_MAX_PAGES = 100;

export const vercelConnectionOption = () => {
  return {
    name: "Vercel" as const,
    app: AppConnectionProvider.Vercel as const,
    methods: Object.values(VercelConnectionMethod) as [VercelConnectionMethod.ApiToken]
  };
};

interface ApiResponse<T> {
  pagination?: {
    count: number;
    next: number | null;
  };
  data: T[];
  [key: string]: unknown;
}

const isVercelScopeError = (error: unknown) => {
  const upstreamError = error instanceof RuleViolationError ? causeOf(error) : error;
  return (
    isAxiosError(upstreamError) && (upstreamError.response?.status === 403 || upstreamError.response?.status === 404)
  );
};

export class VercelClient {
  constructor(private readonly connection: Pick<TVercelConnectionConfig, "credentials">) {}

  private get apiToken() {
    return this.connection.credentials.apiToken;
  }

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection;

    try {
      // Project-scoped tokens can list projects without access to user metadata.
      await request.get(`${IntegrationUrls.VERCEL_API_URL}/v10/projects`, {
        params: { limit: 1 },
        headers: {
          Authorization: `Bearer ${inputCredentials.apiToken}`
        }
      });
    } catch (error: unknown) {
      if (isAxiosError(error) && (error.response?.status === 401 || error.response?.status === 403)) {
        throw new RuleViolationError({
          cause: error,
          message:
            "Failed to validate the Vercel API token. Verify that the token is valid, has not expired, and has access to the projects you want to sync."
        });
      }
      throw new RuleViolationError({
        cause: error,
        message: "Could not validate the Vercel API token. Try again later."
      });
    }

    return inputCredentials;
  }

  async listTeams(): Promise<VercelTeam[]> {
    const { apiToken } = this;

    const teams = await this.fetchAllPages<VercelTeam>({
      apiUrl: `${IntegrationUrls.VERCEL_API_URL}/v2/teams`,
      initialParams: {},
      dataPath: "teams"
    });

    try {
      const personalAccountResponse = await request.get<VercelUserResponse>(`${IntegrationUrls.VERCEL_API_URL}/v2/user`, {
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Accept-Encoding": "application/json"
        }
      });

      if (personalAccountResponse?.data?.user) {
        const { user } = personalAccountResponse.data;
        teams.push({
          id: user.id,
          name: user.name || "Personal Account",
          slug: user.username || "personal"
        });
      }
    } catch (error) {
      if (!isVercelScopeError(error)) throw error;
    }

    return teams;
  }

  async listProjects(projectSearch?: string): Promise<VercelOrgWithApps[]> {
    let orgs: VercelTeam[];
    try {
      orgs = await this.listTeams();
    } catch (error) {
      if (!isVercelScopeError(error)) throw error;
      return this.listScopedProjects(projectSearch);
    }

    if (!orgs.length) return this.listScopedProjects(projectSearch);

    const orgPromises = orgs.map(async (org) => {
      try {
        const projects = await this.fetchOrgProjects(org.id, projectSearch);
        return {
          ...org,
          apps: await Promise.all(projects.map((project) => this.fetchProjectDetails(project, org.id)))
        };
      } catch (error) {
        if (isVercelScopeError(error)) return null;
        throw error;
      }
    });

    const results = await Promise.all(orgPromises);
    return results.filter((result) => result !== null);
  }

  private async listScopedProjects(projectSearch?: string): Promise<VercelOrgWithApps[]> {
    const projects = await this.fetchOrgProjects(undefined, projectSearch);
    const orgs = new Map<string, VercelOrgWithApps>();

    projects.forEach((project) => {
      if (!project.accountId) {
        throw new RuleViolationError({
          message: `Vercel did not return the owning account for project '${project.id}' in the response. Try again later.`
        });
      }

      let org = orgs.get(project.accountId);
      if (!org) {
        org = { id: project.accountId, name: project.accountId, slug: project.accountId, apps: [] };
        orgs.set(project.accountId, org);
      }
      org.apps.push(project);
    });

    return Promise.all(
      Array.from(orgs.values()).map(async (org) => ({
        ...org,
        apps: await Promise.all(org.apps.map((project) => this.fetchProjectDetails(project, org.id)))
      }))
    );
  }

  private async fetchProjectDetails(project: VercelApp, teamId: string): Promise<VercelApp> {
    const [envs, previewBranches] = await Promise.all([
      this.fetchProjectEnvironments(project.id, teamId),
      this.fetchPreviewBranches(project.id, teamId)
    ]);

    return { name: project.name, id: project.id, envs, previewBranches };
  }

  private async fetchAllPages<T>({
    apiUrl,
    initialParams,
    dataPath,
    maxItems
  }: {
    apiUrl: string;
    initialParams?: Record<string, string | number>;
    dataPath?: string;
    maxItems?: number;
  }): Promise<T[]> {
    const allItems: T[] = [];
    let hasMoreItems = true;
    let pageCount = 0;
    let params: Record<string, string | number> = { limit: 100, ...initialParams };

    while (hasMoreItems && (!maxItems || allItems.length < maxItems)) {
      pageCount += 1;
      if (pageCount > VERCEL_MAX_PAGES) {
        throw new RuleViolationError({
          message: "Vercel returned too many pages of results. Try again later."
        });
      }

      try {
        const response = await request.get<ApiResponse<T> | T[]>(apiUrl, {
          params,
          headers: {
            Authorization: `Bearer ${this.apiToken}`,
            "Accept-Encoding": "application/json"
          }
        });

        if (!response?.data) {
          throw new ExternalSystemError({
            message: "Vercel returned an empty or invalid response while loading resources. Try again later."
          });
        }

        let itemsData: T[];

        if (Array.isArray(response.data)) {
          itemsData = response.data;
        } else if (dataPath && dataPath in response.data) {
          itemsData = response.data[dataPath] as T[];
        } else {
          itemsData = response.data.data;
        }

        if (!Array.isArray(itemsData)) {
          throw new ExternalSystemError({
            message: "Vercel returned an invalid resource list. Try again later."
          });
        }

        allItems.push(...itemsData);

        if (!Array.isArray(response.data) && response.data.pagination?.next) {
          params = { ...params, until: response.data.pagination.next };
        } else {
          hasMoreItems = false;
        }
      } catch (error) {
        if (isAxiosError(error)) {
          throw new RuleViolationError({
            cause: error,
            message: "Failed to load Vercel resources. Verify the API token's permissions and try again."
          });
        }
        throw error;
      }
    }

    return allItems;
  }

  private async fetchOrgProjects(orgId: string | undefined, projectSearch?: string): Promise<VercelProject[]> {
    const params: Record<string, string | number> = {
      ...(orgId ? { teamId: orgId } : {}),
      ...(projectSearch ? { search: projectSearch } : {}),
      limit: 10
    };
    return this.fetchAllPages<VercelProject>({
      apiUrl: `${IntegrationUrls.VERCEL_API_URL}/v10/projects`,
      initialParams: params,
      dataPath: "projects",
      maxItems: 10
    });
  }

  private async fetchProjectEnvironments(projectId: string, teamId: string): Promise<VercelEnvironment[]> {
    try {
      return await this.fetchAllPages<VercelEnvironment>({
        apiUrl: `${IntegrationUrls.VERCEL_API_URL}/v9/projects/${projectId}/custom-environments?teamId=${teamId}`,
        initialParams: {},
        dataPath: "environments"
      });
    } catch (error) {
      return [];
    }
  }

  private async fetchPreviewBranches(projectId: string, teamId: string): Promise<string[]> {
    try {
      const { data } = await request.get<TVercelBranches[]>(
        `${IntegrationUrls.VERCEL_API_URL}/v1/integrations/git-branches`,
        {
          params: {
            projectId,
          teamId
          },
          headers: {
            Authorization: `Bearer ${this.apiToken}`,
            "Accept-Encoding": "application/json"
          }
        }
      );
      return data.filter((b) => b.ref !== "main").map((b) => b.ref);
    } catch (error) {
      return [];
    }
  }
}
