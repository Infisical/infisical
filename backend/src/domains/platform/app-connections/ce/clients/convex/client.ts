/* eslint-disable no-await-in-loop */
import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ConvexConnectionMethod } from "../../models/providers/convex/convex-connection-enums";
import {
  TConvexApiDeployment,
  TConvexConnection,
  TConvexConnectionConfig,
  TConvexDeployment
} from "../../models/providers/convex/convex-connection-types";
import { convexErrorMessage } from "./errors";

export const CONVEX_API_BASE_URL = "https://api.convex.dev";

const CONVEX_DEPLOYMENT_PAGE_SIZE = 100;
const CONVEX_DEPLOYMENT_MAX_PAGES = 50;

export const convexConnectionOption = () => {
  return {
    name: "Convex" as const,
    app: AppConnectionProvider.Convex as const,
    methods: Object.values(ConvexConnectionMethod) as [ConvexConnectionMethod.PersonalAccessToken]
  };
};

const convexApiHeaders = (accessToken: string) => ({
  Authorization: `Bearer ${accessToken}`,
  Accept: "application/json"
});

// A deployment's own API takes the same token under its own scheme
export const convexDeploymentHeaders = (accessToken: string) => ({
  Authorization: `Convex ${accessToken}`,
  Accept: "application/json"
});

/** Talks to the Convex management API with one connection's personal access token. */
export class ConvexClient {
  constructor(private readonly connection: Pick<TConvexConnectionConfig | TConvexConnection, "credentials">) {}

  private get baseUrl() {
    return removeTrailingSlash(this.connection.credentials.instanceUrl || CONVEX_API_BASE_URL);
  }

  private get headers() {
    return convexApiHeaders(this.connection.credentials.accessToken);
  }

  async validateCredentials() {
    try {
      await safeRequest.get(`${this.baseUrl}/v1/list_personal_access_tokens`, {
        headers: this.headers,
        validateStatus: (status) => status === 200
      });
    } catch (e) {
      if (isBadRequestError(e)) throw e;
      logger.error({ error: convexErrorMessage(e) }, "failed to connect");
      throw new AuthenticationRefusedError({
        message: "Unable to validate connection: verify that your access token and instance URL are correct"
      });
    }

    return this.connection.credentials;
  }

  async listDeployments(): Promise<TConvexDeployment[]> {
    const teamIds = await this.listTeamIds();
    const results = await Promise.allSettled(teamIds.map((teamId) => this.listTeamDeployments(teamId)));

    // One team the token cannot read should not hide the others; only fail when every team does
    const teamDeployments: TConvexApiDeployment[][] = [];
    let firstFailure: unknown;
    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        teamDeployments.push(result.value);
        return;
      }
      firstFailure ??= result.reason;
      logger.warn(
        { error: convexErrorMessage(result.reason) },
        `Failed to list Convex deployments for team [teamId=${teamIds[index]}]`
      );
    });

    if (teamIds.length && !teamDeployments.length) throw firstFailure;

    // Local deployments run on a developer's machine and have no URL Infisical could reach
    return teamDeployments
      .flat()
      .filter((deployment) => deployment.deploymentUrl)
      .map(({ name, deploymentType }) => ({ name, type: deploymentType }));
  }

  // The URL comes from Convex, answering for the connection's own token, so a sync can never send that token to a
  // host chosen in its configuration
  async getDeploymentUrl(deploymentName: string) {
    const { data } = await safeRequest.get<TConvexApiDeployment>(
      `${this.baseUrl}/v1/deployments/${encodeURIComponent(deploymentName)}`,
      { headers: this.headers }
    );

    if (!data.deploymentUrl) {
      throw new RuleViolationError({
        message: `Convex deployment '${deploymentName}' is not a cloud deployment, so Infisical cannot reach it. Choose a cloud deployment.`
      });
    }

    return removeTrailingSlash(data.deploymentUrl);
  }

  // Convex documents no endpoint that lists a personal access token's teams (token_details only answers
  // OAuth team tokens), so this reads the one its dashboard uses
  private async listTeamIds() {
    const { data } = await safeRequest.get<{ id: number }[]>(`${this.baseUrl}/api/dashboard/teams`, {
      headers: this.headers
    });

    return data.map((team) => team.id);
  }

  private async listTeamDeployments(teamId: number) {
    const deployments: TConvexApiDeployment[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < CONVEX_DEPLOYMENT_MAX_PAGES; page += 1) {
      const { data } = await safeRequest.get<{
        items: TConvexApiDeployment[];
        pagination: { hasMore: boolean; nextCursor?: string | null };
      }>(`${this.baseUrl}/v1/teams/${teamId}/list_deployments`, {
        headers: this.headers,
        params: { limit: CONVEX_DEPLOYMENT_PAGE_SIZE, cursor }
      });

      deployments.push(...data.items);

      if (!data.pagination.hasMore || !data.pagination.nextCursor) return deployments;
      cursor = data.pagination.nextCursor;
    }

    throw new Error(
      `Convex returned more than ${CONVEX_DEPLOYMENT_MAX_PAGES * CONVEX_DEPLOYMENT_PAGE_SIZE} deployments for one team, which exceeds the listing cap.`
    );
  }
}
