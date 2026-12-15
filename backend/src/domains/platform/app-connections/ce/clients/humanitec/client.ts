import { AxiosError, AxiosResponse } from "axios";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { HumanitecConnectionMethod } from "../../models/providers/humanitec/humanitec-connection-enums";
import {
  HumanitecApp,
  HumanitecOrg,
  HumanitecOrgWithApps,
  THumanitecConnectionConfig
} from "../../models/providers/humanitec/humanitec-connection-types";

export const humanitecConnectionOption = () => ({
  name: "Humanitec" as const,
  app: AppConnectionProvider.Humanitec as const,
  methods: Object.values(HumanitecConnectionMethod) as [HumanitecConnectionMethod.ApiToken]
});

/** Talks to the Humanitec API with one connection's API token. */
export class HumanitecClient {
  constructor(private readonly connection: Pick<THumanitecConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection;

    let response: AxiosResponse<HumanitecOrg[]> | null = null;

    try {
      response = await request.get<HumanitecOrg[]>(`${IntegrationUrls.HUMANITEC_API_URL}/orgs`, {
        headers: {
          Authorization: `Bearer ${inputCredentials.apiToken}`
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

    if (!response?.data) {
      throw new ExternalSystemError({
        message: "Failed to get organizations: Response was empty"
      });
    }

    return inputCredentials;
  }

  async listOrganizations(): Promise<HumanitecOrgWithApps[]> {
    const {
      credentials: { apiToken }
    } = this.connection;
    const response = await request.get<HumanitecOrg[]>(`${IntegrationUrls.HUMANITEC_API_URL}/orgs`, {
      headers: {
        Authorization: `Bearer ${apiToken}`
      }
    });

    if (!response.data) {
      throw new ExternalSystemError({
        message: "Failed to get organizations: Response was empty"
      });
    }
    const orgs = response.data;
    const orgsWithApps: HumanitecOrgWithApps[] = [];

    for (const org of orgs) {
      // eslint-disable-next-line no-await-in-loop
      const appsResponse = await request.get<HumanitecApp[]>(
        `${IntegrationUrls.HUMANITEC_API_URL}/orgs/${org.id}/apps`,
        {
          headers: {
            Authorization: `Bearer ${apiToken}`
          }
        }
      );

      if (appsResponse.data) {
        const apps = appsResponse.data;
        orgsWithApps.push({
          ...org,
          apps: apps.map((app) => ({
            name: app.name,
            id: app.id,
            envs: app.envs
          }))
        });
      }
    }
    return orgsWithApps;
  }
}
