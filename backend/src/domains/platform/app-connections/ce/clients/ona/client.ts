import { AxiosError } from "axios";

/* eslint-disable no-await-in-loop */
import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { OnaConnectionMethod } from "../../models/providers/ona/ona-connection-enums";
import {
  TOnaConnectionConfig,
  TOnaProject,
  TOnaProjectListResponse
} from "../../models/providers/ona/ona-connection-types";

const GET_AUTHENTICATED_IDENTITY_PATH = "/gitpod.v1.IdentityService/GetAuthenticatedIdentity";
const ONA_LIST_PROJECTS_PATH = "/gitpod.v1.ProjectService/ListProjects";
const ONA_API_URL = "https://app.gitpod.io/api";
const ONA_PAGE_SIZE = 100;

export const onaConnectionOption = () => {
  return {
    name: "Ona" as const,
    app: AppConnectionProvider.Ona as const,
    methods: Object.values(OnaConnectionMethod) as [OnaConnectionMethod.PersonalAccessToken]
  };
};

/** Talks to the Ona (Gitpod) API with one connection's personal access token. */
export class OnaClient {
  constructor(private readonly connection: Pick<TOnaConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection;

    try {
      await request.post(
        `${ONA_API_URL}${GET_AUTHENTICATED_IDENTITY_PATH}`,
        {},
        {
          headers: {
            Authorization: `Bearer ${inputCredentials.personalAccessToken}`,
            "Content-Type": "application/json"
          }
        }
      );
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

  async listProjects(): Promise<TOnaProject[]> {
    const { personalAccessToken } = this.connection.credentials;

    const allProjects: TOnaProject[] = [];
    let token: string | undefined;
    let hasMoreProjects = true;

    try {
      while (hasMoreProjects) {
        const body: { pagination: { pageSize: number; token?: string } } = {
          pagination: { pageSize: ONA_PAGE_SIZE, ...(token ? { token } : {}) }
        };

        const { data } = await request.post<TOnaProjectListResponse>(`${ONA_API_URL}${ONA_LIST_PROJECTS_PATH}`, body, {
          headers: {
            Authorization: `Bearer ${personalAccessToken}`,
            "Content-Type": "application/json"
          }
        });

        if (data?.projects?.length) {
          allProjects.push(
            ...data.projects.map((project) => ({
              id: project.id,
              name: project.metadata?.name || ""
            }))
          );
        }

        token = data?.pagination?.nextToken || undefined;
        hasMoreProjects = Boolean(token);
      }
    } catch (error) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to fetch Ona projects: ${
            error.response?.data ? JSON.stringify(error.response?.data) : error.message || "Unknown error"
          }`
        });
      }
      throw error;
    }

    logger.info({ allProjects }, "Ona projects fetched successfully");

    return allProjects;
  }
}
