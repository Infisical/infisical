import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { BitbucketConnectionMethod } from "../../models/providers/bitbucket/bitbucket-connection-enums";
import {
  TBitbucketConnectionConfig,
  TBitbucketEnvironment,
  TBitbucketRepo,
  TBitbucketWorkspace
} from "../../models/providers/bitbucket/bitbucket-connection-types";
import { ensureBitbucketRateLimitNotExceeded } from "./errors";

const BITBUCKET_MAX_PAGES = 10;
const BITBUCKET_PAGE_SIZE = 100;

interface BitbucketWorkspaceMembership {
  workspace: { slug: string };
}

interface BitbucketPaginatedResponse<T> {
  values: T[];
  next?: string;
}

export const bitbucketConnectionOption = () => ({
  name: "Bitbucket" as const,
  app: AppConnectionProvider.Bitbucket as const,
  methods: Object.values(BitbucketConnectionMethod) as [BitbucketConnectionMethod.ApiToken]
});

export const bitbucketAuthHeader = (email: string, apiToken: string): string => {
  return `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`;
};

export class BitbucketClient {
  constructor(private readonly connection: Pick<TBitbucketConnectionConfig, "credentials">) {}

  async getUser() {
    try {
      const { data } = await request.get<{ username: string }>(`${IntegrationUrls.BITBUCKET_API_URL}/2.0/user`, {
        headers: this.headers
      });

      return data;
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
  }

  async validateCredentials() {
    await this.getUser();
    return this.connection.credentials;
  }

  async listWorkspaces(search?: string): Promise<TBitbucketWorkspace[]> {
    const baseUrl = new URL(`${IntegrationUrls.BITBUCKET_API_URL}/2.0/user/workspaces`);
    baseUrl.searchParams.set("pagelen", BITBUCKET_PAGE_SIZE.toString());
    if (search) {
      baseUrl.searchParams.set("q", `slug ~ "${search.replace(/"/g, "")}"`);
    }

    try {
      // Workspaces are returned as memberships; follow the pagination so owners of
      // more than one page of workspaces are not silently truncated at 100.
      const memberships = await this.paginate<BitbucketWorkspaceMembership>(baseUrl.toString());

      return memberships.map((membership) => ({ slug: membership.workspace.slug }));
    } catch (error) {
      return ensureBitbucketRateLimitNotExceeded(error);
    }
  }

  async listRepositories(workspaceSlug: string, search?: string) {
    const encodedSlug = encodeURIComponent(workspaceSlug);

    try {
      const baseUrl = new URL(`${IntegrationUrls.BITBUCKET_API_URL}/2.0/repositories/${encodedSlug}`);
      baseUrl.searchParams.set("pagelen", String(BITBUCKET_PAGE_SIZE));
      baseUrl.searchParams.set("sort", "slug");
      if (search) {
        baseUrl.searchParams.set("q", `name ~ "${search.replace(/"/g, "")}"`);
      }

      return await this.paginate<TBitbucketRepo>(baseUrl.toString());
    } catch (error) {
      return ensureBitbucketRateLimitNotExceeded(error);
    }
  }

  async listEnvironments(workspaceSlug: string, repositorySlug: string) {
    // We still need to paginate this one as it's the only endpoint we use that doesn't support searching
    // https://developer.atlassian.com/cloud/bitbucket/rest/api-group-deployments/#api-repositories-workspace-repo-slug-environments-get
    return this.paginate<TBitbucketEnvironment>(
      `${IntegrationUrls.BITBUCKET_API_URL}/2.0/repositories/${encodeURIComponent(workspaceSlug)}/${encodeURIComponent(repositorySlug)}/environments?pagelen=${BITBUCKET_PAGE_SIZE}`
    );
  }

  private get headers() {
    const { email, apiToken } = this.connection.credentials;

    return {
      Authorization: bitbucketAuthHeader(email, apiToken),
      Accept: "application/json"
    };
  }

  private async paginate<T>(url: string): Promise<T[]> {
    const { headers } = this;
    const { origin: apiOrigin } = new URL(url);
    let allItems: T[] = [];
    let nextUrl: string | undefined = url;
    let iterationCount = 0;

    try {
      while (nextUrl && iterationCount < BITBUCKET_MAX_PAGES) {
        // The credentials ride on every page, so a next link that leaves the
        // Bitbucket API origin — or one that is not a URL at all — must not
        // be followed. Keep what the pages before it returned.
        let pageOrigin: string | null = null;
        try {
          pageOrigin = new URL(nextUrl).origin;
        } catch {
          pageOrigin = null;
        }
        if (pageOrigin !== apiOrigin) {
          logger.warn(`Bitbucket pagination stopped: the next link does not point at ${apiOrigin}`);
          nextUrl = undefined;
          break;
        }

        // eslint-disable-next-line no-await-in-loop
        const { data }: { data: BitbucketPaginatedResponse<T> } = await request.get(nextUrl, { headers });

        allItems = allItems.concat(data.values);
        nextUrl = data.next;
        iterationCount += 1;
      }
    } catch (error) {
      ensureBitbucketRateLimitNotExceeded(error);
    }

    if (nextUrl) logger.warn(`Bitbucket listing truncated after ${BITBUCKET_MAX_PAGES} pages`);

    return allItems;
  }
}
