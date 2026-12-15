import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TravisCIConnectionMethod } from "../../models/providers/travis-ci/travis-ci-connection-enums";
import {
  TravisCIBranch,
  TravisCIRepository,
  TTravisCIConnectionConfig
} from "../../models/providers/travis-ci/travis-ci-connection-types";

const travisCIApiHeaders = (apiToken: string) => ({
  Authorization: `token ${apiToken}`,
  "Travis-API-Version": "3",
  Accept: "application/json"
});

type TravisCIPaginationMeta = {
  is_last?: boolean;
  next?: { "@href": string } | null;
};

const resolveNextTravisCIUrl = (pagination: TravisCIPaginationMeta | undefined): string | undefined => {
  const nextHref = pagination?.next?.["@href"];
  if (pagination?.is_last || !nextHref) return undefined;
  return nextHref.startsWith("http") ? nextHref : `${IntegrationUrls.TRAVISCI_API_URL}${nextHref}`;
};

export const travisCIConnectionOption = () => ({
  name: "Travis CI" as const,
  app: AppConnectionProvider.TravisCI as const,
  methods: Object.values(TravisCIConnectionMethod) as [TravisCIConnectionMethod.ApiToken]
});

/** Talks to the Travis CI API with one connection's API token. */
export class TravisCIClient {
  constructor(private readonly connection: Pick<TTravisCIConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection;

    try {
      await request.get(`${IntegrationUrls.TRAVISCI_API_URL}/user`, {
        headers: travisCIApiHeaders(inputCredentials.apiToken)
      });
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${
            error.response?.data ? JSON.stringify(error.response?.data) : error.message || "Unknown error"
          }`
        });
      }
      throw new RuleViolationError({
        message: `Unable to validate connection: ${(error as Error).message || "Verify credentials"}`
      });
    }

    return inputCredentials;
  }

  async listRepositories(): Promise<TravisCIRepository[]> {
    const {
      credentials: { apiToken }
    } = this.connection;

    try {
      type TravisCIRepositoriesResponse = {
        "@pagination"?: TravisCIPaginationMeta;
        repositories?: { id: string | number; slug: string }[];
      };

      const allRepos: { id: string | number; slug: string }[] = [];
      let nextUrl: string | undefined = `${IntegrationUrls.TRAVISCI_API_URL}/repos`;

      while (nextUrl) {
        // eslint-disable-next-line no-await-in-loop
        const { data }: { data: TravisCIRepositoriesResponse } = await request.get(nextUrl, {
          headers: travisCIApiHeaders(apiToken)
        });

        if (Array.isArray(data.repositories)) {
          allRepos.push(...data.repositories);
        }

        nextUrl = resolveNextTravisCIUrl(data["@pagination"]);
      }

      return allRepos.map((repo) => ({
        id: String(repo.id),
        slug: repo.slug,
        name: repo.slug?.split("/")[1] ?? repo.slug
      }));
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to fetch Travis CI repositories: ${
            error.response?.data ? JSON.stringify(error.response?.data) : error.message || "Unknown error"
          }`
        });
      }
      throw error;
    }
  }

  async listBranches(repositoryId: string): Promise<TravisCIBranch[]> {
    const {
      credentials: { apiToken }
    } = this.connection;

    try {
      type TravisCIBranchesResponse = {
        "@pagination"?: TravisCIPaginationMeta;
        branches?: { name: string; default_branch?: boolean }[];
      };

      const allBranches: { name: string; default_branch?: boolean }[] = [];
      let nextUrl: string | undefined =
        `${IntegrationUrls.TRAVISCI_API_URL}/repo/${encodeURIComponent(repositoryId)}/branches`;

      while (nextUrl) {
        // eslint-disable-next-line no-await-in-loop
        const { data }: { data: TravisCIBranchesResponse } = await request.get(nextUrl, {
          headers: travisCIApiHeaders(apiToken)
        });

        if (Array.isArray(data.branches)) {
          allBranches.push(...data.branches);
        }

        nextUrl = resolveNextTravisCIUrl(data["@pagination"]);
      }

      return allBranches.map((branch) => ({
        name: branch.name,
        isDefault: Boolean(branch.default_branch)
      }));
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to fetch Travis CI branches: ${
            error.response?.data ? JSON.stringify(error.response?.data) : error.message || "Unknown error"
          }`
        });
      }
      throw error;
    }
  }
}
