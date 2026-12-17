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
import { travisCIErrorMessage } from "./errors";

type TravisCIPaginationMeta = {
  is_last?: boolean;
  next?: { "@href": string } | null;
};

export const travisCIConnectionOption = () => ({
  name: "Travis CI" as const,
  app: AppConnectionProvider.TravisCI as const,
  methods: Object.values(TravisCIConnectionMethod) as [TravisCIConnectionMethod.ApiToken]
});

export class TravisCIClient {
  constructor(private readonly connection: Pick<TTravisCIConnectionConfig, "credentials">) {}

  private static travisCIApiHeaders(apiToken: string) {
    return {
      Authorization: `token ${apiToken}`,
      "Travis-API-Version": "3",
      Accept: "application/json"
    };
  }

  private static resolveNextTravisCIUrl(pagination: TravisCIPaginationMeta | undefined): string | undefined {
    const nextHref = pagination?.next?.["@href"];
    if (pagination?.is_last || !nextHref) return undefined;
    return nextHref.startsWith("http") ? nextHref : `${IntegrationUrls.TRAVISCI_API_URL}${nextHref}`;
  }

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection;

    try {
      await request.get(`${IntegrationUrls.TRAVISCI_API_URL}/user`, {
        headers: TravisCIClient.travisCIApiHeaders(inputCredentials.apiToken)
      });
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${travisCIErrorMessage(error)}`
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
          headers: TravisCIClient.travisCIApiHeaders(apiToken)
        });

        if (Array.isArray(data.repositories)) {
          allRepos.push(...data.repositories);
        }

        nextUrl = TravisCIClient.resolveNextTravisCIUrl(data["@pagination"]);
      }

      return allRepos.map((repo) => ({
        id: String(repo.id),
        slug: repo.slug,
        name: repo.slug?.split("/")[1] ?? repo.slug
      }));
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to fetch Travis CI repositories: ${travisCIErrorMessage(error)}`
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
          headers: TravisCIClient.travisCIApiHeaders(apiToken)
        });

        if (Array.isArray(data.branches)) {
          allBranches.push(...data.branches);
        }

        nextUrl = TravisCIClient.resolveNextTravisCIUrl(data["@pagination"]);
      }

      return allBranches.map((branch) => ({
        name: branch.name,
        isDefault: Boolean(branch.default_branch)
      }));
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to fetch Travis CI branches: ${travisCIErrorMessage(error)}`
        });
      }
      throw error;
    }
  }
}
